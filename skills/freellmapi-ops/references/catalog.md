# Catalog operations reference

Management API facts and hard-won provider notes. Verified on desktop 0.16.26 (2026-11-13) unless noted.

## Management API

- Base: `http://127.0.0.1:<port>`, port from `%APPDATA%\FreeLLMAPI\config.json` (31415). `ops.mjs` reads it; `ops.mjs cli <command>` runs the npm CLI against it (`cli --help`).
- Auth: `POST /api/auth/desktop-session` (empty JSON body) returns a session token; send it as `Authorization: Bearer <token>`; revoke with `POST /api/auth/logout`. `ops.mjs` keeps the token in memory and logs out in `finally`; `ops.mjs cli` passes it to the CLI child through its environment only. The session token does not authenticate `/v1`.
- `GET /api/keys`: id, platform, label, status, enabled, monthlyUsage, `cooldowns[]` (modelId, expiresAtMs, remainingMs). The list also carries masked key and base URL fields; project only what the task needs.
- `GET /api/models`: flat array; id, platform, modelId, displayName, enabled, keyCount, source (`catalog` or `user`), endpointScope, supportsTools, supportsVision, contextWindow, limits.
- `POST /api/models`: platform, modelId, displayName?, contextWindow?, supportsTools?, supportsVision?, rpm/rpd/tpm/tpd limits?. Also updates fallback and auto-including profiles and clears tombstones. 409 means the row exists.
- `PATCH /api/models/{id}`: partial update (`{"enabled": true}`). `DELETE /api/models/{id}` records a tombstone (catalog row) or a custom tombstone (custom row).
- `POST /api/models/{id}/test`: uses the configured provider key; returns `success`, `latencyMs`, `error`. The app throttles repeat tests of one model (429 with Retry-After).
- Rate limit: 600 requests/minute on the management API. Pace bulk calls about 120 ms apart; unpaced sweeps return 429 and misclassify working models as broken. `cli test-sample` paces (`--pace`); the fork add path paces and stops at the first 429.
- Direct SQLite writes skip fallback/profile updates, tombstone handling and cache invalidation, and Windows filesystem virtualization can show a different DB than the live one. Use the API.

## Error taxonomy for `test-sample`

| Class | Typical text | Meaning and action |
|---|---|---|
| ok | | Model answered. |
| no-key | `No enabled API key is currently available for this model` | Check the model's `enabled` flag first (`cli inventory --platform p --list-models`), then key cooldowns and quota. Re-enable with `cli enable-models`. A keyless provider (AI Horde, Kilo, OVH) needs one `api_keys` row: `POST /api/keys` with only `{platform}`. |
| rate-limit | 429, Rate limit, Daily Token Cap, "Model test is throttled" | Upstream or app throttle. Wait, then retest; the queue stops after 2 in a row. |
| quota | 402, credit insufficient, `403 ... Free plan` | Free tier exhausted or plan-restricted. Account state; delete subscription-only ids before re-probing the rest. |
| consent | `needs your consent for these providers: <slug>` | UnoRouter and OpenRouter `:free` pools: consent is granted once per upstream account in the browser. Account state, not a bad id. |
| banned | `401 This token status is unavailable`, "User has been banned", revoked token | Account banned. The queue stops on the first one. |
| not-found | 404, model not found | Upstream renamed or dropped the id: fix `modelId` or delete the row. |
| upstream-5xx | 500, 503, maintenance | Retry later. |
| modality | `is a search provider`, `supports /v1/audio/speech, not chat`, `does not support chat` | Non-chat model registered as chat by design. Keep non-chat ids out of the chat list. |
| timeout | timed out, aborted | Provider slow; retest once later before judging the model. |
| model-error | anything else, e.g. `returned a different or missing response` | Provider response does not match the OpenAI chat schema. |

## Provider notes

- Adapters with `supportsChat === false` (search, speech, decision) are refused by `POST /api/models`. A custom endpoint registration classifies nothing, so registering an audio or image roster against an OpenAI-compatible endpoint creates rows that can only fail. Filter ids by keyword before bulk-adding (drop rows from the JSON file; `models add` has no skip filter).
- Hard-restricted free routes in the adapters: KiosAPI accepts only its five `FREE_ROUTES` ids, NovAI only its two `CHAT_MODELS`, Kenari only ids ending `:free`, BeatAPI decision ids `jev-*` only. Anything else is a guaranteed upstream rejection.
- APINex Free caps each key at 5 requests/minute across all models and the app pre-throttles locally, so a burst answers "No enabled API key" without reaching APINex. Pace at 4/minute (`--pace 15000`). A subscription-only id answers 402, which the app reads as a credit cooldown.
- One probe queue per upstream account. A custom endpoint on a built-in provider's host (UnoRouter, KiosAPI, Kenari, LLMTR) is the same account as the built-in. Two parallel queues on one UnoRouter free account got it banned on 2026-11-14. `test-sample` runs queues one after another, one request in flight; test such a pair in a single run, one platform at a time.
- Non-chat smoke tests use the unified key (`settings.unified_api_key`) against `POST /v1/images/generations`, `/v1/audio/speech`, `/v1/audio/transcriptions` (multipart `file`) and `/v1/embeddings`; the `freellm` skill covers these calls.
- The signed catalog is a baseline; the owner's rows sit on top for every modality. Each table (`models`, `media_models`, `embedding_models`) has `source`: `catalog` rows follow each sync, `user` rows are never updated or pruned by it. `POST /api/media` (`platform, modelId, modality, meta?`) and `POST /api/embeddings` (`platform, modelId, dimensions`) add user rows on built-in platforms; `POST /api/media/custom` stays the way to bind a row to a custom base URL. `PATCH /api/media/{id}` and `/api/embeddings/{id}` edit `enabled, priority, displayName, quotaLabel` (media also `meta`); a content edit claims a catalog row, an `enabled` toggle does not. `DELETE` on either blocks the row with a user tombstone (custom rows just go). `POST /api/{models,media,embeddings}/{id}/claim|release` moves a row between the two; release is 409 unless the applied catalog lists it. `GET /api/catalog/local`, `/api/catalog/overlap` and `/api/catalog/tombstones` (plus `POST`/`DELETE` with `{kind, platform, modelId}`) list user rows, overlaps and blocks. `ops.mjs cli catalog` wraps all of this.
- The daily custom-endpoint sync honours tombstones, so cleanups survive it, and it adds upstream ids it has not seen before.
- Provider-key swap without the key entering the transcript: click the site's copy button, read the clipboard in a local script (`Get-Clipboard -Raw`), `PATCH /api/keys/:id {key}`, clear the clipboard, print only the length.
- A provider that threw errors from a custom adapter can be fixed in this checkout, then upstreamed from a branch cut from `upstream/main` (see `AGENTS.md`, fork model).

- New-provider sign-up runs in the Orca browser with "Continue with Google" on the owner's Gmail. When `orca click` fails with "could not protect the user's keyboard focus", `orca focus --element <ref>` then `orca keypress --key Enter` goes through. The key goes in through stdin (`printf %s "$K" | ops.mjs cli keys add P`); a catalog-less provider then needs `cli models add` with the id from its public `/v1/models`. Puter blocks every API call (`phone_verification_required`) until the account verifies a phone number, which only the owner can do.
- Sign-ups on 2026-12-26: SerpApi, NagaAI, Gonka Broker, Pinecone, Mixlayer and Numes all took Continue with Google with no phone, card or captcha. Read the new key by overriding `navigator.clipboard.writeText` in the page, clicking the site's copy button and piping the captured value to `cli keys add`; SerpApi keeps it in `#private-api-key` `data-api-key`. The free catalog had only Pinecone's embeddings, so the chat rows, NagaAI speech, `serpapi-search` and Gonka `BAAI/bge-m3` are user rows. Model lists: `mixlayer.ai/v1/models`, `api.naga.ac/v1/models` (1,000+ rows: keep `:free` with `availability.status = served`), `proxy.gonkabroker.com/v1/models`; Numes needs a key, its public list is `numes.ai/models?q=free`. NagaAI `scaledown/toolcall:free` answers only with tools, so it is not registered.
## Researching missing models

1. `ops.mjs cli inventory` lists platforms with their keys and models. Search, chat, image, audio, embedding and decision providers are separate; a search key with zero chat models is expected.
2. For each platform, fetch the provider's live official model endpoint, pricing page and docs (browser with the existing session when fetch and search show nothing). A zero price in one modality or a marketing catalog page is not proof of free access.
3. Compare exact ids with `cli inventory --platform <p> --list-models`. Add a model when the official source shows the exact id and free eligibility for the user's scope. Leave unknown or paid ones out and record them as unresolved.
4. `displayName` = official display name, `modelId` = exact provider id (a display name is not a routing alias; check the adapter). Set `contextWindow`, `supportsTools`, `supportsVision` from provider data only; leave unknown fields unset.
5. Write the additions to a JSON array file, run `cli models add <file> --dry-run`, then without `--dry-run`. Done = `N added, M already present, 0 failed.`
6. Keep a progress file per task (sources, timestamps, modality, free eligibility, additions, unresolved) so work survives context compaction. Credentials stay out of progress files and reports.
7. `cli test-sample --platform <p> -n 2`. Report each provider as verified (all sampled ok), partially verified, not tested, or blocked, with the class and evidence. Two samples never mark a whole catalog verified.
