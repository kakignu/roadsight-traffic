# roadsight-traffic

Relay for the RoadSight iOS app: every 20 minutes a GitHub Actions job fetches Taiwan
provincial-highway (省道) live road events (accidents, closures, roadworks) from TDX and
publishes a compact JSON on GitHub Pages:

    https://kakignu.github.io/roadsight-traffic/thb_events.json

One token call and one data call per run keeps usage inside the TDX free tier
(about 2,200 calls / ~150 MB a month ≈ 2.4 of the 3 free points).

Secrets (Settings → Secrets and variables → Actions): `TDX_CLIENT_ID`, `TDX_CLIENT_SECRET`.
Pages (Settings → Pages): Source = GitHub Actions.

資料來源：交通部運輸資料流通服務平臺(TDX)

## Enforcement data freshness (daily)

`.github/workflows/enforcement_check.yml` runs `scripts/check_enforcement_sources.mjs` once a day
(03:17 Taiwan time). It downloads each Taiwan official 科技執法 / 違停 / 區間 / 測速 open-data source,
fingerprints it, and writes per-source last-changed dates and a version number to Firestore
`appConfig/enforcementSources` (project roadsight-99928). Set `forceVersion` in that document above
the current value to make every app re-download.

Secret: `GOOGLE_SERVICE_ACCOUNT_JSON` (service account `enforcement-checker`, role Cloud Datastore User).
