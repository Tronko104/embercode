## 0.5.41 - 2026-12-26

- **VPN Gate exit with probe ok is no longer thrown away on an egress
  timeout**: after the winning tunnel is moved into the main namespace, the
  egress check is retried 3 times with a shorter timeout. If the route is up,
  the probe just succeeded and the check still fails (timeout, echo error), the
  exit is accepted using the IP verified before the probe; the failure is
  logged with the echo URL and the error. A missing route or a home-IP leak is
  still rejected. `lib/egress-check.mjs` now reports every URL it tries and
  the error on stderr, and the guard log keeps that detail.
- **Probe reads the real stream end and leaves a trace**: `probeGatewayQuota`
  reads until `finish`/`[DONE]` (with a small `max_tokens`), so a
  `FreeUsageLimitError` that arrives after the first content chunk is detected.
  Every probe logs model, session/project id, identity headers (redacted
  bearer), event types, text/reasoning lengths, finish reason, elapsed time,
  `retry-after` and error body in `gateway.log`. `quota-probe.mjs` loads the
  persisted request identity and the TUI recovery probe uses the session that
  hit the limit, not a random one. `embercode doctor --net` prints the same
  probe detail.
- **Background pool-fill has its own VPN Gate chooser**: the fill no longer
  shares the used-server list of the main rotation search, so it does not fail
  with `no VPN Gate server left to try` after the main search used the list; it
  resets its list and reloads once if empty, and logs list/selected counts.
- **Rotation logs**: `gateway.log` now logs the rotate request, the pool size
  and each pooled exit tried, accepted or failed (pooled exits are tried
  before any new tunnel), and the selected exit.

## 0.5.40 - 2026-12-26

- **Guard startup diagnostics**: the root helper and network code write
  timestamped lines for every startup phase (baseline, namespace, preferred
  exit, WARP, VPN Gate, Tor, Riseup, probe, control socket, CLI, pool-fill,
  cleanup) to `~/.embercode/logs/gateway.log`. `EMBERCODE_DEBUG=1 embercode`
  echoes the same lines to stderr, and `embercode doctor --net` always does
  and now also runs a real quota probe.
- **No silent startup hang**: every startup phase has a hard timeout, the
  quota probe has an overall timeout on top of its own fetch timeout and
  kills its whole process group on timeout, DNS and `wgcf` calls are bounded,
  and background pool-fill tasks are time-limited. `ip` commands use a 10s
  timeout so Ctrl+C stays responsive.
- **Ctrl+C during startup**: the helper aborts immediately while waiting for
  tunnels, and after the CLI starts but before the TUI reports ready it waits
  briefly and then terminates the CLI and cleans up. The CLI sends `ui-ready`
  once the TUI/session has started; from then on Ctrl+C belongs to the TUI
  (interrupt/exit as usual), and three quick Ctrl+C presses force the guard
  to stop anyway.
- **Pool fill starts after the session**: TUI and `embercode run` send the
  background `pool-fill` only after the child has started, with an 8s delay
  and unref'd timer/socket, so it never blocks startup, never shows before
  the TUI, and never keeps the process alive. The startup fill is lighter
  than a rotation search (up to 8 VPN Gate servers and 4 Tor circuits), and
  guard cleanup kills any background OpenVPN/Tor probe processes and removes
  temporary namespaces still open.

## 0.5.39 - 2026-12-26

- **Fix missing root helper module**: `quota-search.mjs` was imported by
  `root-control.mjs` but was missing from the root helper install list, so a
  freshly installed helper crashed on startup with
  `ERR_MODULE_NOT_FOUND` for `/usr/local/libexec/embercode/quota-search.mjs`.
  The module is now copied and checked by the launcher and `doctor`.
- **Complete module verification**: new tests read the root helper `FILES`
  list, resolve every relative import of `root-helper.mjs`, `root-net.mjs`
  and `root-control.mjs` (transitively) and assert each imported module is
  present; `quota-probe.mjs` imports are checked in the installed app folder
  where it runs.
- **Root helper updates on version change**: the installer writes a `.version`
  marker into the helper folder, `/update` and the guarded updater compare the
  marker, all module hashes and stale modules, and always rewrite the helper
  when anything differs. `doctor` now lists missing or invalid helper modules
  explicitly instead of only showing the folder path.

## 0.5.38 - 2026-12-25

- **Wider parallel exit search**: VPN Gate batch sizes scale 20 -> 50 -> 200
  only while the host load allows it (`lib/load-budget.mjs`); freshly opened
  candidates are probed with 8-16 workers and several Tor exits are probed in
  parallel in isolated temporary namespaces. Busy hosts fall back to the
  smaller batch/worker counts instead of lagging.
- **Persistent reserve pool**: when a parallel round finds more than one ok
  exit, one is used immediately and the others are saved in
  `~/.embercode/exit-pool.json` (next to `burned-ips.json`) with the UTC day and
  exit type. The next limit tries pooled exits before opening new tunnels and
  drops an entry that no longer answers ok.
- **Daily pool reset**: entries from before OpenCode's daily reset (00:00 UTC)
  are discarded automatically.
- **Startup background fill**: TUI and `embercode run` send a non-blocking
  `pool-fill` request at startup, so other exits are probed in the background
  even when the active IP already works; ok exits are added to the pool.
- **Wait for reset instead of exiting**: when every tested exit truly answered
  the free limit, both the TUI and `embercode run` wait for the 00:00 UTC reset
  with a clear message and restart automatically (Ctrl+C still stops the wait).
- **`embercode run` auto-recovery**: `run` now watches stderr for the free
  limit, rotates the exit IP and resumes the session with `continue`, like the
  TUI.
- **Silent auto-continue and honest failure wording**: the automatic
  `continue` after a limit reset stays silent (patch 0018), and the final
  message still distinguishes "VPN Gate list unreachable" (network error) from
  "every tested exit is exhausted" (proven free limit on every probed exit).

## 0.5.37 - 2026-12-25

- **Probe quota reale**: `probeGatewayQuota` non dichiara piu `ok` al primo
  evento. Legge il flusso fino al primo contenuto reale (`text` o `tool_calls`)
  e rileva anche un errore di limite arrivato dopo chunk vuoti o di reasoning
  (`FreeUsageLimitError`, `FreeLimitGoActiveError`, "Free usage limit reached",
  "usage limit reached", kind `limit`). Un flusso vuoto o chiuso subito e un
  errore transitorio, non un exit ok. Un exit che risponde limite non viene
  piu scelto, quindi il riavvio con "continue" non rientra nello stesso loop.
- **Ricerca exit a tre esiti**: ogni exit e classificato come limite, errore
  transitorio (timeout, rete, lista non caricata) o riuscito. Gli errori
  transitori non marcano l'IP come bruciato e vengono ritentati con backoff
  (`quota-search.mjs`, retry in VPN Gate, Tor e Riseup). La lista VPN Gate
  viene ricaricata davvero, copre fino a 400 server e ogni rotazione puo
  riprovare i server non bruciati. Timeout del controllo egress aumentati
  (5s per servizio, 9s complessivi, 12-20s per l'attesa del tunnel).
- **Messaggio finale onesto**: "tutti gli IP esauriti" appare solo se ogni exit
  effettivamente provato ha risposto limite e nessun exit e fallito per errore
  di rete o provider non disponibile. Altrimenti il messaggio dice che alcuni
  exit sono falliti per errori di rete e che non si puo concludere che il
  limite copra tutti gli IP.
- **Burn dell'IP corrente**: `guard.rotate` inoltra davvero `burnCurrent` al
  root helper (prima leggeva l'opzione sbagliata), quindi l'IP che ha risposto
  limite viene salvato in `burned-ips.json` e mai riproposto.
- **Test**: nuovi test per probe streaming, tracker di esaurimento, rotazione
  auto con errori transitori, retry lista VPN Gate e messaggi di stop.

## 0.5.36 - 2026-12-25

- **`/update` funziona con WARP attivo**: il guard esegue l'update sul host
  network tramite il root helper (`lib/guard-update.mjs`), fuori dalla
  namespace WARP che rompe il DNS di github.com. Il client della fork
  (`lib/update-host.mjs`) usa il control socket per version check, release
  readiness e apply (`0020-embercode-update-host.patch`); se l'helper non e
  disponibile resta un fallback diretto con retry e codeload. Il controllo
  versione all'avvio e il banner del menu usano lo stesso percorso host.
- **Update automatico senza prompt sudo**: il root helper scarica l'archivio
  della release, lo valida e lo estrae in una cartella root-owned, esegue
  `scripts/install.sh` come utente normale, verifica `VERSION` e aggiorna
  atomicamente i propri moduli root-owned dallo stesso archivio verificato.
  Nessun `sudo -A` o askpass bloccante; se serve ancora sudo senza cache,
  viene usato solo `sudo -n` con l'istruzione manuale chiara.
- **Errori chiari e nessun file parziale**: retry e fallback
  GitHub/codeload, controllo gzip/tar e layout archivio, messaggi con causa e
  suggerimento, `install.sh` riscritto in inglese che verifica e prepara i
  download in staging prima di sostituire l'installazione esistente. Un
  download fallito lascia versione e root helper invariati.
- **Menu e regole invariate**: il menu mostra sempre
  `Nuova versione di EmberCode vX disponibile, /update per installare`;
  `/update` aggiorna solo EmberCode e mai OpenCode.
- **Docs e test**: README, ARCHITECTURE e CHANGELOG aggiornati; nuovi test per
  update host, control socket, root helper, `install.sh` e patch 0020.

## 0.5.35 - 2026-12-25

- **Menu preset AI OMO-Slim**: dialogo piu largo con wrapping completo delle
  righe, nessun testo tagliato; ogni agente mostra il modello proposto e quello
  attuale, la selezione e evidenziata e si puo cambiare il modello di un agente
  dalla lista completa dei modelli disponibili. Navigazione con frecce, Invio
  e Esc. Patch fork `0019-embercode-preset-dialog.patch` (solo opzione `wrap`,
  `size` per `ui.dialog.select` e scroll della riga selezionata).
- **Muse Ember 1.1 Free**: incluso tra i modelli gratuiti anche se esposto solo
  dall'API Responses (`supportsResponses`), aggiunto alla lista di fallback e
  selezionabile nel menu preset quando OpenCode lo offre. Corretto il generatore
  AI che passava l'oggetto modello invece del suo id: ora la proposta arriva
  davvero dal modello e non e piu tutta `Fallback choice`.
- **Preferenza modelli**: ordine Muse Ember -> DeepSeek -> qualsiasi modello
  disponibile; se un modello manca o fallisce si passa al successivo senza
  errori e senza mostrare avvisi.
- **Docs**: README e CHANGELOG aggiornati alla 0.5.35.

## 0.5.34 - 2026-12-24

- **Sicurezza script**: `uninstall.sh`, `uninstall-root-helper.sh` e
  `install-root-helper.sh` validano `EMBERCODE_INSTALL_DIR`, `BIN_DIR` e
  `EMBERCODE_HELPER_DIR` prima di cancellare o cambiare proprietario.
- **Addon e notifiche**: corretto il `catch` senza `err` in `addons.mjs`;
  l'auto-continue silenzioso ora e per sessione; `EMBERCODE_APP_ROOT` viene
  passato alla TUI e il preset AI accetta anche `EMBERCODE_ROOT`.
- **Bozze**: bozze con soli allegati, agenti, skill o testo incollato vengono
  salvate, ripristinate e non piu cancellate alla chiusura.
- **Pairing e controllo**: `pair` adotta solo una registrazione nuova e un
  processo del servizio, non un PID riciclato; il socket di controllo rifiuta
  richieste oltre 64 KiB.
- **Rete**: un cambio gateway Riseup fallito ripristina il tunnel precedente;
  WARP/VPN Gate/Tor restano invariati.
- **Doctor e strumenti**: `doctor` riscarica un wgcf corrotto e controlla tor;
  `toolEditFile` rifiuta file oltre 2 MiB.
- **Docs**: README e CHANGELOG aggiornati alla 0.5.34.

## 0.5.28 - 2026-12-24

- **nft opzionale**: rimosso `nft` dai binari obbligatori del root helper;
  `scripts/install-online.sh` installa `nftables` e `embercode doctor` avvisa
  senza bloccare se manca. Senza `nft` Tor non parte, ma WARP, VPN Gate e
  Riseup funzionano come prima.
- **RiseupVPN sicuro**: `parseRiseupGateways` valida `ip_address` (solo IPv4 o
  IPv6 con `net.isIP`), `host` (solo caratteri hostname) e `port` (1..65535) e
  scarta i gateway non validi; la configurazione OpenVPN usa la allowlist
  condivisa delle direttive e rifiuta endpoint o percorsi con newline.
- **Guard piu affidabile**: `checkTunnel` considera anche l'interfaccia Tor,
  `routeReady` verifica che il `dev` della route sia proprio quello richiesto,
  `ensureTorStarted` installa il filtro nftables prima della route predefinita
  e prima di avviare Tor, `freshTorTunnel` rimuove il tunnel su ogni errore
  dopo l'avvio e `freshGateTunnel` assegna il vincitore prima di toccare la
  namespace principale (niente race tra worker).
- **Ambiente del figlio guardato**: `EMBERCODE_EGRESS_VIA` legge
  `state.via` (non piu un campo inesistente) e viene passato anche
  `EMBERCODE_EGRESS_COUNTRY`.
- **Provider e strumenti**: lo stream SSE si ferma davvero su `[DONE]` senza
  attendere il timeout; il timeout di bash uccide l'intero process group
  (SIGTERM, poi SIGKILL); `toolReadFile` legge a blocchi, si ferma dopo
  `offset+limit` righe, rifiuta file binari o oltre 2 MiB e taglia l'output a
  `MAX_OUTPUT_CHARS`.
- **Avviso update nel menu principale** (patch fork
  `0015-embercode-update-notice.patch`): il menu mostra
  `Nuova versione di EmberCode vX disponibile, /update per installare`; `/update`
  continua a installare solo EmberCode. Il renderer standalone avvolge il testo
  su terminali stretti senza nascondere `/update`.
- **Compatibilita**: `oh-my-opencode-slim` 3.0.10 e le 15 skill Superpowers
  restano invariati; test aggiunti per verificare che config utente e skill
  esistenti non vengano modificate.

## 0.5.27 - 2026-12-24

- **oh-my-opencode-slim preinstallato**: all'avvio EmberCode registra il plugin
  `oh-my-opencode-slim` nella configurazione OpenCode isolata
  (`~/.embercode/tui/config/opencode/opencode.json` o `.jsonc`) e genera
  `oh-my-opencode-slim.json` con i preset upstream `openai` e `opencode-go`
  (default `openai`), come l'installer ufficiale. Se l'utente ha gia una
  configurazione OpenCode o Slim (`.json`/`.jsonc`) i suoi valori vengono
  preservati e il plugin viene solo aggiunto se manca; nessuna sovrascrittura.
  `scripts/install.sh` scarica anche il pacchetto npm pinnato 3.0.10 con SHA-256
  in `vendor/oh-my-opencode-slim`.
- **Superpowers preinstallato e aggiornabile**: `scripts/install.sh` scarica le
  skill dal commit upstream pinnato `522986dabe61efd8bee711a6ffe30df679cf6195`
  (v7.1.0, 15 skill) in `vendor/superpowers`, e il wrapper le sincronizza in
  `~/.embercode/tui/config/opencode/skills/superpowers/`. Le skill con lo stesso
  nome gia presenti nell'utente (config EmberCode o `.opencode/skills` del
  progetto) vengono saltate, non sovrascritte; gli aggiornamenti sostituiscono
  solo la copia gestita.
- **Notifiche native EmberCode** (patch fork `0014-embercode-notify.patch`):
  eventi separati `permission`, `complete`, `error`, `question`,
  `subagent_complete`, `user_cancelled`, `plan_exit`, `session_started`,
  `user_message`; canali `sound`, `notification` (popup desktop),
  `bell`, `command`; configurazione per evento e per canale in
  `~/.embercode/notify.json` (creata al primo avvio, mai sovrascritta) con
  `minDuration`, `suppressWhenFocused`, `debounceMs`, `showProjectName`,
  `showIcon`, `timeout`, volume, comando e argomenti. Il titolo include il nome
  del progetto; su KDE/Wayland usa `notify-send` con app `EmberCode` e l'icona
  EmberCode (`docs/embercode-icon.svg`, `EMBERCODE_ICON`). `/notify` attiva/disattiva
  il mute globale (stato in `~/.embercode/notify-state.json`). Non dipende dal
  plugin esterno `@mohak34/opencode-notifier`.
- **Identita EmberCode**: nuovo `docs/EMBERCODE-IDENTITY.md` e `AGENTS.md`;
  il blocco viene iniettato nel prompt di sistema della TUI (config
  `instructions` in modalita diretta e proxy), nel proxy gateway e nell'agente
  standalone. Il modello si presenta come EmberCode, cita repo, fork OpenCode
  v2.6.4 e le differenze (guard WARP/VPN Gate/Tor/Riseup con rotazione IP e
  cache IP bruciati, comandi `embercode`, `embercode pair`, `pair --remote` con
  link `/auth/connect/<code>` e QR per l'app Android, `/update` solo EmberCode,
  notifiche desktop e wordmark, app Android).

## 0.5.26 - 2026-12-24

- Removed the brackets logo from the CLI/TUI: header, exit epilogue, mini
  splash, standalone TUI renderer and README are back to the 0.5.23 block
  wordmark (`ember` grey 46 columns, `code` white 35 columns, 6 rows). The
  bracket logo is not used in the CLI/TUI anymore. Patch
  `0012-embercode-brackets-logo.patch` and `docs/logo.svg` are removed; the
  `/update` banner width fix and all other changes stay.

## 0.5.25 - 2026-12-24

- Fix `/update` and the home-menu update notice: `releaseReady()` used
  `Effect.catchAll`, which does not exist in Effect 4.1.0, so the updater threw
  `k3.catchAll is not a function` and the update check never completed. It now
  uses `Effect.orElseSucceed(() => false)` (same Effect API as the rest of the
  fork). The startup check can run again and shows the
  `/update per installare EmberCode vX` banner in the main menu as soon as a
  newer release is really downloadable; `/update` only downloads and installs
  EmberCode packages.
- Main-menu update banner width: the banner is no longer limited to the
  compact 22-column logo width. It stays on one line on normal terminals and
  shrinks cleanly on narrow ones; the standalone TUI renderer centres the
  banner and truncates it on very narrow widths instead of overflowing.
- Main-menu logo: the EmberCode bracket mark stays as in 0.5.24, with the
  `embercode` wordmark as one compact bold row beside it (six-row mark, 12
  columns; 9-column wordmark; 22 columns total) so it no longer fills the
  terminal or covers the prompt. Narrow terminals still stack the mark above
  the wordmark below 26 columns and show plain bold `embercode` below 22
  columns or on short terminals.

## 0.5.24 - 2026-12-24

- `embercode pair` and `embercode pair --remote` (plus the fork options `--yes`
  and `--url`) now work through the EmberCode wrapper. The exact arguments are
  forwarded to the fork binary inside the network guard instead of being
  treated as a folder (`folder not found: pair`). The pairing server and the
  `--remote` OpenTunnel tunnel run in the isolated namespace and use the guard
  exit (WARP/VPN Gate/Tor/Riseup), so the real IP is never exposed.
- Local `pair` links: the root helper forwards the pairing service port on the
  host `127.0.0.1` into the namespace (same relay as OAuth loopback, no 15
  minute expiry). After the fork prints the link/QR the wrapper keeps the guard
  alive while the service runs; Ctrl+C stops the service and closes the tunnel.
  On cleanup the root helper also kills any remaining process in the namespace
  (`ip netns pids`) before deleting it.
- New EmberCode logo: the two thick square brackets with rounded outer corner
  blocks from the brand image replace the old block wordmark in the TUI home
  header, exit epilogue, mini splash, standalone TUI renderer and README
  (`docs/logo.svg`). The 12x6 block-cell mark uses the theme text colour (day
  and night), keeps bold `embercode` next to it, stacks on narrow terminals and
  falls back to plain bold `embercode` below 22 columns.
- Fork patch `0012-embercode-brackets-logo.patch`; release workflow now runs
  the unit tests before building the fork binary.

## 0.5.23 - 2026-12-24

- Wordmark: `embercode` is now shorter and wider (6 rows, square pixels) so it
  no longer looks tall and squashed.
- Finish sound volume raised to 1.0; the KDE notification now appears when the
  agent finishes a turn (`notify-send`), with the terminal escape as fallback.
- A short KDE notification appears once when the TUI finally opens after the
  tunnel setup.
- The `/update per installare EmberCode ...` notice is shown in the main menu
  whenever a newer release is actually downloadable, even if an earlier notice
  was dismissed.
- Last exit reuse: if a session ends before its IP hits the free limit and the
  daily UTC reset has not happened yet, the next launch tries that same exit
  first (VPN Gate server, Riseup gateway, Tor exit or WARP); only the exit that
  answered the limit is remembered as burned.
- Startup keeps the current exit marked as burned when the limit is reached and
  then searches again; VPN Gate startup tries more batches, WARP never accepts a
  burned address, and `last-egress.json` stores server metadata.
- `ctrl+c` (and `ctrl+d`) exit the TUI when the prompt is empty; the root helper
  install includes `last-egress.mjs`.

## 0.5.22 - 2026-12-24

- OAuth logins with a loopback callback (Composio and any other MCP/OAuth
  integration) now work inside the guard. The TUI and its server run in the
  isolated network namespace, so a callback listener on 127.0.0.1 there was
  unreachable from the browser on the host (`ERR_CONNECTION_REFUSED`).
- New fork patch `0010-oauth-loopback-host-forward.patch`: every loopback
  callback listener asks the root helper, over the control socket, to forward
  the same port on the host's 127.0.0.1 into the namespace for the lifetime of
  the listener (and closes the forward when the OAuth attempt ends).
- New root helper modules `oauth-forward.mjs` and `oauth-relay.mjs`: the host
  listener pipes each browser connection through a short-lived relay inside the
  namespace; ports 1024-65535 only, at most 8 at once, 15 minute safety expiry.
  OAuth commands are handled outside the rotation queue so they never wait for
  a tunnel change. Paste-redirect remains available as before.

## 0.5.21 - 2026-12-24

- RiseupVPN is now the last exit, not the first: startup tries WARP, then VPN
  Gate, then Tor, then Riseup; auto rotation tries VPN Gate batches, then Tor,
  then a Riseup gateway as the reliable reserve. Mode `riseup` still forces it.
- New persistent cache of addresses that already answered the free limit
  (`lib/burned-cache.mjs`, stored in `~/.embercode/burned-ips.json`): exit IPs,
  Riseup gateways and VPN Gate servers are remembered until the next daily
  reset (00:00 UTC = 01:00 Europe/Rome). Parallel VPN Gate batches skip burned
  servers before opening a tunnel and never test the same address twice.
- Root helper install now includes `burned-cache.mjs`.

## 0.5.20 - 2026-12-24

- Free limit reset at any time: the guard now uses **RiseupVPN** free anonymous
  OpenVPN gateways as its first exit. Riseup hands out a client certificate and
  a gateway list with no account; each gateway is a different public exit IP,
  so when OpenCode answers `FreeUsageLimitError` the guard switches to the next
  gateway and gets a fresh quota in about 5 seconds.
- Startup tries Riseup first, then WARP, then VPN Gate and Tor. Gateways that
  answered the free limit are remembered and skipped on the next rotation;
  when every gateway is used the old fallbacks still take over.
- The auto-recovery loop allows up to 32 IP changes per session (was 12).
- New `lib/riseup.mjs` with gateway list parsing, OpenVPN config builder and
  anonymous certificate download; new tests for it and for the rotation order.

## 0.5.18 - 2026-12-23

- Free quota exhausted: the guard now checks the free quota with a minimal
  gateway probe inside each candidate exit before reopening the TUI. It only
  reopens with `continue` on the first exit that answers ok; TUI restarts no
  longer happen on every IP change.
- VPN Gate rotation now tries candidates in parallel batches (20, then 50, then
  up to 200 at once), keeping the first handshake that completes and passes the
  quota probe. Countries refused for the model are skipped automatically.
- Tor is available as a fallback exit (transparent proxy inside the namespace
  with nftables leak protection, new circuit per rotation via control port)
  after VPN Gate has no more working exits. Tries Tor at startup too if WARP
  and VPN Gate fail.

## 0.5.17 - 2026-12-23

- MCP/Composio OAuth login from the TUI: closing the dialog no longer cancels
  the pending attempt and its loopback callback server, so the browser can
  finish the redirect instead of getting `ERR_CONNECTION_REFUSED`. A failed
  status poll retries with backoff until the attempt expires (10 minutes)
  instead of closing the dialog on the first error.
- `ctrl+x s` opens the session list; MCP status moved to `ctrl+x z`.

## 0.5.16 - 2026-12-23

- Fix `/update` failing with `sudo: .../scripts/install-root-helper.sh: comando
  non trovato`: the extracted update scripts are not executable, and `/tmp`
  can be mounted noexec. The updater now makes the helper script executable and
  runs it with `bash` under sudo, so the root helper update succeeds and the
  new version is installed.
- `ctrl+x` then `s` now opens the session list (like `ctrl+x l`). The MCP
  status dialog moved to `ctrl+x z` (`/status` still works too).

## 0.5.15 - 2026-12-23

- Finish sound: when the agent finishes a turn EmberCode plays the same sound
  as OpenCode desktop (`staplebops-01`, the `agent` finish sound). Builtin
  attention sounds are enabled by default (`attention.sound` now defaults to
  true, volume 0.4).
- Country refusal during auto-recovery: if the rotated exit IP is in a country
  where the free model is not available ("not available in your country"), the
  guard no longer stalls with the error. The watchdog recognises the refusal
  in the OpenCode log, changes the VPN Gate exit again skipping the countries
  that were refused, and reopens the session with `continue` on its own. No
  `/exit` needed.

## 0.5.14 - 2026-12-23

- `/update` notice: the home-screen `/update` prompt now appears only when the
  release is really installable. Before offering it, the updater checks that
  the release binary, its `.sha256` and the tag archive all answer OK; while a
  release is still building (or broken) no notice is shown.
- Failed update: a failed install no longer counts as a dismissal. The
  `/update` notice comes back on the next start instead of disappearing until
  a new version is published.

## 0.5.13 - 2026-12-23

- Home wordmark: `embercode` now uses the new block wordmark, a clone of the
  OpenCode pixel wordmark. Every glyph is a 4-cell wide (5 for `m`), 5-cell
  tall square grid with the same dark inner cells, `ember` in grey and `code`
  in white, 45 columns in total and 7 rows tall. It stacks in two blocks on
  narrow terminals and falls back to plain bold text when the terminal is too
  small. Same wordmark in the post-exit text.

## 0.5.9 - 2026-12-23

Security, robustness and installer fixes from the static review. The guard,
rotation, direct mode, `/exit`, Ctrl+C and Ctrl+X R behaviour are unchanged.

- Security: `sanitizeOvpnConfig` is now an allowlist for the VPN Gate OpenVPN
  configs. Only the needed client/protocol/TLS directives are kept; `up`,
  `down`, `plugin`, `script-security`, `ipchange`, `route-up`, `setenv`,
  `learn-address`, `client-connect` and all other directives and blocks are
  dropped. Inline blocks are allowed only for `ca`, `cert`, `key`, `tls-auth`,
  `tls-crypt`, `tls-crypt-v2`, `peer-fingerprint` with base64/PEM content;
  configs without `<ca>`, `client` or `remote` are rejected. Verified against
  all 99 configs of the live VPN Gate list: all are accepted.
- Security: the inner namespace script no longer ignores a failed
  `mount --make-rprivate /`: it fails closed before touching
  `/etc/resolv.conf`.
- Root helper: adds a `SIGHUP` cleanup handler. OpenVPN processes get error
  handlers, are waited for after SIGTERM/SIGKILL (no orphans), and their
  `.log` files are removed with the `.conf` files in `freshGateTunnel`.
- Robustness: `isInside` accepts `..cache` and `..hidden` names inside the
  folder; file tools reject non-regular files (FIFO, socket, device) with a
  clear error; `edit` rejects ambiguous `old_string` unless `replace_all` is
  set; `write`/`edit` write atomically (temp file in the same folder, fsync,
  rename, mode preserved, temp removed on error).
- `grep` runs matching in a worker thread with a 2 second timeout (`regex too
  slow`), applies the 1 MB limit to single files too and skips binary files.
- Control socket client resolves immediately on `end`/`close` without a full
  response (`guard closed connection`) instead of waiting 150 s. The Bun HTTP
  transport handles spawn errors and always cleans up (removes the abort
  listener) on every error path, including bad response headers. The direct
  mode log watchdog restarts at offset 0 when the log is truncated/rotated.
- Installer: validates `EMBERCODE_INSTALL_DIR` before any removal (rejects
  empty, system folders, paths not ending in `embercode`, paths outside
  `$HOME`, and paths containing the repo or `$HOME`). `install_bun` verifies
  the existing Bun by version (1.4.4) and pinned SHA-256 for x64 and arm64,
  and downloads/verifies again when it does not match. `uninstall.sh --purge`
  removes only EmberCode files/folders in `~/.embercode` and removes the
  folder only when empty, keeping foreign files.
- Fork TUI `/update`: downloads the archive of the release tag `v<VERSION>`
  and checks that the `VERSION` inside that same archive matches the chosen
  version, so code and version come from the same source.
- Tests: new cases for the OpenVPN allowlist, `isInside` with `..cache`,
  ambiguous edit, FIFO rejection, atomic write, grep timeout/binary/size,
  control socket close, truncated log watchdog, control server, installer
  path validation, Bun hash verification and purge safety. 135 tests.

## 0.5.8 - 2026-12-22

Direct gateway transport and automatic recovery on the free limit.

- The fork TUI now talks to the OpenCode gateway directly with the official
  client transport (no local request emulation): the gateway accepts it and
  answers, where re-sent requests got 429. The model is mapped to the official
  `opencode/<model>` provider; `big-pickle` is used for small tasks (titles)
  and as the default when the chosen model fails in the TUI.
- Free limit auto-recovery: in direct mode EmberCode watches the client log;
  when the exit IP reaches the daily free limit (`Free usage limit reached`)
  it stops the TUI, changes the exit IP (VPN Gate), reopens the same session
  and sends `continue` automatically (up to 12 IP changes per run).
- VPN Gate rotation starts from the lesser-known servers at the bottom of the
  list (the top-score ones are shared and usually already used up), and tries
  more servers at the same time: 20 per batch, 3 batches by default.
  `EMBERCODE_GATE_PARALLEL=50` or `all` changes the batch size.
- `embercode run <prompt>` uses the same direct transport.
- Fork TUI: Ctrl+C never exits EmberCode; it only interrupts the input or the
  running turn. Exit only with `/exit`. Ctrl+X then R opens the reasoning
  effort menu for the active model and applies the choice to the session.
- The fork reports the upstream OpenCode 2.6.4 base version in its HTTP
  User-Agent, so the gateway accepts direct requests; the UI still shows 0.5.8.

## 0.5.7 - 2026-12-22

Fix the real 0.5.5/0.5.6 failures on Arch with the WARP guard: silent same-IP
retries, long hidden rotation spinners and ENETUNREACH retry loops.

- On a 429 / free usage limit with an active guard the gateway proxy now
  rotates the request identity and the exit IP immediately (no same-IP quick
  retries). The first hops rotate WARP; after `gateAfter` hops (default 2) it
  asks for the VPN Gate exit. Same-IP WARP answers switch to VPN Gate early.
  Rotations stop at `maxRotationsPerTurn` (default 4) or `limitBudgetMs`
  (default 90 s) with a clear message in the transcript.
- Live footer status: `lib/status.mjs` writes `gateway-status.json` and the
  fork footer polls it (`util/embercode-guard.ts`), showing
  `● rotating WARP...`, `● rotating VPN Gate...`, `● restoring WARP tunnel...`
  and the new exit IP (`● WARP <ip>` / `● VPN Gate <ip>`).
- Tunnel readiness and recovery: `root-net.mjs` waits for the tunnel link and
  IPv4 route, probes egress with a short timeout before declaring a tunnel
  ready, and `root-control.mjs` has a `check` command that verifies and
  recreates the tunnel if needed. The proxy handles ENETUNREACH and other
  tunnel errors by asking the guard to check/restore the tunnel at most
  `maxNetworkRecoveries` times (default 2), then stops with a readable error.
  Terminal gateway errors are sent as non-retryable SSE errors so the fork TUI
  shows the message instead of its own `Retrying in ...` loop.
- Restart path: each launch rotates the persisted request identity; the CLI
  compares the new exit IP with `~/.embercode/last-egress.json`, tries a
  rotation when WARP reused the same address, and otherwise says clearly in
  the footer why the same IP is reused.
- Fork patch regenerated (live footer guard status); tests for always-429
  rotation/cap, successful rotation resume, ENETUNREACH recovery, persistent
  ENETUNREACH stop and fresh-launch identity.
- Version 0.5.7; release binary rebuilt, `fork/SHA256SUMS` updated. From
  0.5.5 install this release with the curl installer (the 0.5.5 binary has
  the old flow compiled in).

## 0.5.6 - 2026-12-22

Home wordmark, post-exit text and clean update close after the 0.5.4 -> 0.5.5
`/update` test on Arch.

- Home wordmark rebuilt from pixel grids on the original OpenCode v2.6.4
  block font (same four-row style, `█▀▀█ / █__█ / ▀▀▀▀` outlines and shadow
  cells). `ember` is grey and `code` is white; the wordmark is 44 columns
  wide (24 + 1 gap + 19). Glyphs are 4 columns wide like upstream; `m` uses
  5 columns (three stems with two shadow cells) and `r` uses 3 columns (no
  trailing blanks), so letter spacing and all row widths are aligned. The
  logo stacks below 48 columns and falls back to plain bold `embercode`
  below 22 columns. Rendered in a PTY before release.
- Post-exit epilogue (`packages/tui/src/util/presentation.ts`) now prints the
  `embercode` wordmark, `EmberCode aggiornato a vX, riavvia con embercode`
  and `Run embercode to use vX` (was `Run opencode ...`). Startup/continue
  strings that still said `opencode` were changed to `embercode`:
  `Continue embercode -s <id>`, `embercode mini -s <id>`, `embercode models`,
  and the fallback terminal/window title. Internal identifiers, event names,
  provider IDs, `opencode.json` and URLs are unchanged.
- `/update` flow: after a successful update the TUI no longer resumes and
  asks for Restart. It stays suspended, exits cleanly with code 0 and prints
  the epilogue message; start `embercode` again for the new version. If the
  update fails or the password prompt is cancelled, the TUI resumes as
  before and shows the error. Verified in a PTY from 0.5.4: askpass prompt,
  one exit, installed VERSION 0.5.6.
- Fork patch regenerated; tests check the new wordmark rows, the epilogue
  strings and the single-exit update flow.
- Version 0.5.6; release binary rebuilt, `fork/SHA256SUMS` updated.

## 0.5.5 - 2026-12-22

EmberCode home wordmark and `/update` test release from 0.5.4.

- TUI home wordmark: the official OpenCode block logo is replaced by
  `embercode` in the same four-row pixel/block style and two-tone palette.
  Left half `ember` is grey, right half `code` is white; the block glyphs use
  the same `_`, `^`, `~`, `,` shadow cells. The new wordmark is 45 columns
  wide (25 + 1 gap + 19); `component/logo.tsx` computes the width, stacks the
  two halves below 49 columns and shows plain bold `embercode` below 22
  columns, so the home layout stays centred and intact. The epilogue wordmark
  printed after exit uses the same `logo` object and shows `embercode` too.
  Everything else in the TUI is unchanged: `/title`, `/update`, the guard
  status line and all other texts, keys, dialogs and behaviour stay as before.
- Fork patch regenerated; tests check the new wordmark rows and fallbacks.
- Version 0.5.5; release binary rebuilt, `fork/SHA256SUMS` updated. Use
  `/update` from 0.5.4 on Arch to install it (askpass prompt on the normal
  terminal, then restart).

## 0.5.4 - 2026-12-22

Fix `/update` on Arch when the root helper must be updated: `sudo` failed with
"a terminal is required to read the password" because the TUI kept the
terminal in raw mode / alternate screen and the updater child had no tty.

- Fork updater (`packages/cli/src/services/updater.ts`): when the helper
  `FILES` changed, install the helper with `sudo -A` and a temporary askpass
  script. The script opens `/dev/tty`, writes the sudo prompt there and reads
  the password with echo off; Ctrl+C restores echo and exits 130. Missing
  `sudo` or a cancelled password fails with a clear message and leaves the
  previous helper installed. The updater child is now spawned with
  `detached: false`: Effect's process spawner detaches children on Linux by
  default, which removed the controlling terminal and made `/dev/tty` and
  `sudo` fail with "a terminal is required".
- TUI (`packages/tui/src/context/update-notification.tsx`): before
  `updater.apply()` call `renderer.suspend()` to leave the alternate screen
  and restore normal terminal mode, and always call `renderer.resume()` after
  the update (success or failure), so the password is typed on a normal
  terminal and the dialog then shows the outcome / Restart.
- Fork patch regenerated; tests check the suspend/askpass path.
- Version 0.5.4; release binary rebuilt and `fork/SHA256SUMS` updated.

## 0.5.3 - 2026-12-22

Fix the two failures seen on Arch 0.5.2: misleading guard failure on exit and the TUI stuck on "thinking" with no text.

- Guard status/exit: the wordmark + `Session Continue opencode -s ...` lines
  are the official TUI epilogue printed **after** quitting, and exit code 130
  is a normal TUI exit on Ctrl+C. 0.5.2 printed
  `network guard did not start (exit code 130)` for any non-zero exit, after
  the TUI had already taken the terminal. Now the launcher waits for the
  helper, ignores SIGINT while waiting, and only prints
  `network guard did not start (exit code 10)` when the helper reports a real
  startup failure. `root-helper.mjs` prints the clear error before the TUI
  starts and exits with code 10 (`fail()` default); after the CLI starts it
  ignores SIGINT and cleans up when the CLI exits.
- Ctrl+C: the CLI no longer forwards SIGINT to the TUI (the terminal already
  delivers it to the whole foreground process group), and the helper no longer
  kills the TUI on the first SIGINT. The TUI receives one SIGINT and keeps its
  normal cancel / exit behaviour; only SIGTERM is forwarded.
- Guard status line: restored in the fork footer. The home footer and the
  prompt footer show `● WARP <ip>` when the guard is active
  (`EMBERCODE_IN_GUARD=1`, IP from `EMBERCODE_EGRESS_IP`) and `○ guard off`
  otherwise. Fork patch updated.
- Streaming hang: `lib/gateway-proxy.mjs` waited for `forwardCompletion` to
  aggregate the **whole** upstream answer before writing a single SSE byte.
  Under the tunnel (or during slow 429 quick-retries / WARP -> VPN Gate
  rotations) the TUI showed an endless spinner and no text. The proxy now uses
  the new `streamCompletion` async generator and writes headers immediately,
  an initial `: embercode connected` comment, periodic `: keepalive` comments
  (default 10 s), and every reasoning/text/tool-call delta as soon as it
  arrives. 429 before content is retried/rotated transparently; 429 or error
  after content has started ends the stream with an SSE `error` event and does
  not duplicate the partial answer. Non-streaming requests still use
  `forwardCompletion`.
- Tests: new cases for incremental SSE flush timing, keepalive during a 429
  rotation, mid-stream 429 SSE error, guard footer status in the fork patch,
  and launcher/helper/CLI Ctrl+C semantics.

## 0.5.2 - 2026-12-22

Install and update without compiling OpenCode on the user's machine.

- Prebuilt TUI fork: `.github/workflows/release-fork.yml` builds
  `embercode-linux-x64` on a GitHub Actions runner and publishes it to
  GitHub Release `v0.5.2` with `embercode-linux-x64.sha256`.
- `scripts/install.sh`: downloads `embercode-linux-x64` from the release,
  verifies the SHA-256 (`fork/SHA256SUMS` and the release `.sha256`), and
  installs it in `~/.local/share/embercode/fork/bin/embercode`. It no longer
  downloads the OpenCode source, Bun 1.4.4 or the 2.6 GB of build dependencies.
  Local compilation is only an explicit fallback (`EMBERCODE_BUILD_FORK=1`).
  The installer copies only `fork/patches` and `fork/SHA256SUMS` and removes
  failed-build leftovers (`fork/src`, `fork/node_modules`, `fork/build`).
- `scripts/build-fork.sh`: removes its automatic temp build folder on exit
  unless `EMBERCODE_KEEP_BUILD=1`.
- `lib/gateway-proxy.mjs`: fixed the fork provider config for OpenCode 2.6:
  `capabilities.tools` is now a boolean and `input`/`output` are present, so
  OpenCode accepts the `embercode` provider instead of discarding it as
  malformed and falling back to the built-in free provider (which failed with
  `Update OpenCode to the latest version to use free models`). Chat now goes
  through the local proxy to the EmberCode gateway.
- Fork patch: `/title` is now a global command. On a chat with messages it
  regenerates the title; on an empty session (home) it shows
  `session is empty: send a message first` and makes no model call.
- `/update` runs the same `scripts/install.sh` (download and verify the
  release binary) and keeps the helper update behind `cmp` + `sudo` only when
  the root helper files changed.
- Tests: new `test/install-release.test.mjs` (release download + SHA-256
  verify + cleanup, bad SHA rejection without compiling, missing asset error,
  patch/workflow checks) and updated `test/gateway-proxy.test.mjs`: 108 tests.

## 0.5.1 - 2026-12-22

Fix startup in the real network guard: `embercode` crashed with
`Error: listen EADDRNOTAVAIL: address not available 127.0.0.1` when the fork
started the local gateway proxy inside the isolated network namespace.

- Cause: a new Linux network namespace starts with the loopback interface `lo`
  DOWN, so binding `127.0.0.1` fails with `EADDRNOTAVAIL`. The old CLI did not
  bind loopback, so the guard never needed `lo`.
- Fix (`lib/root-net.mjs`, `lib/root-helper.mjs`): `ensureLoopback()` runs
  `ip netns exec <ns> ip link set lo up` right after `ip netns add`, before
  any tunnel setup and before the CLI or the fork TUI starts.
- `lib/gateway-proxy.mjs`: a listen error is now wrapped in a clear message
  (`gateway proxy cannot listen on 127.0.0.1:<port>: the loopback interface
  'lo' is down in the network namespace`) with the original error code.
- `lib/cli.mjs`: catches proxy startup errors and exits with a clean
  `embercode: cannot start the local gateway proxy: ...` message instead of an
  uncaught Node stack trace. It builds the fork provider config once, checks
  that `baseURL` is `http://127.0.0.1:<actual proxy port>/v1`, and passes that
  same config in `OPENCODE_CONFIG_CONTENT`.
- `lib/launcher.mjs`: after `sudo -v`, checks `sudo -n true` so the guard
  fails early with a clear message when sudo credentials are not cached for
  non-interactive use; a non-zero helper exit prints `network guard did not
  start (exit code N)`.
- Tests: new `test/netns-lo.test.mjs` (loopback command, helper ordering,
  real `EADDRNOTAVAIL` in a user network namespace with `lo` down and then up, plus an unassigned bind address mapped to the clear
  message, fork URL check, non-interactive sudo checks). 104 tests.

## 0.5.0 - 2026-12-22

The TUI is now a real fork of the official OpenCode v2.6.4 TUI
(`anomalyco/opencode` tag v2.6.4, TypeScript/Solid on OpenTUI) instead of a
hand-written Node clone. Every official behaviour comes from the upstream
source: `ctrl+x` leader keys, `/` completion that always works, full command
palette, sessions, tabs, themes, dialogs, `/help`, `/exit` and all other
OpenCode commands and menus.

- `fork/patches/0001-embercode-fork.patch`: minimal patch on top of upstream
  v2.6.4.
  - `/title` (slash command `session.title`): regenerates the session title
    from the conversation with the official title generator; on an empty
    session it shows `session is empty: send a message first` and calls no
    model.
  - `/update`: the updater now checks
    `https://raw.githubusercontent.com/Tronko104/embercode/main/VERSION`,
    shows `/update per installare EmberCode vX` in the home screen only when
    the remote version is newer, and installs EmberCode from the
    `main.tar.gz` tarball by running `scripts/install.sh`; the root helper is
    re-run with `sudo` only when its `FILES` changed. Never updates OpenCode.
  - Branding: EmberCode window title, update dialog and update command.
- `lib/gateway-proxy.mjs`: local OpenAI-compatible gateway proxy in front of
  the fork. It sends every request to the EmberCode free gateway with the
  official headers, the EmberCode `<env>` block, Auto JB when enabled,
  per-request identity, quick retry and WARP -> VPN Gate rotation through the
  existing guard control socket (fallback provider supported).
- `lib/cli.mjs`: `embercode` inside the guard starts the local proxy and runs
  the fork binary in a PTY with a generated provider config (models from the
  EmberCode free list, `embercode` provider, isolated XDG data folders).
  `run`, `models`, `hop`, `doctor` and the guard are unchanged.
- `scripts/build-fork.sh`: builds the fork binary from the official OpenCode
  v2.6.4 source plus the patch (Bun 1.4.4, single binary). The build was
  executed in the cloud: binary v0.5.0, 239 MB.
- `scripts/install.sh`: installs the fork binary in
  `~/.local/share/embercode/fork/bin/embercode` (from `EMBERCODE_FORK_BIN`,
  an existing `fork/bin/embercode`, or by building with
  `scripts/build-fork.sh`). `scripts/install-online.sh` is unchanged.
- Guard, WARP/VPN Gate, rotation, prompt and tools are not changed.
- Tests: new `test/gateway-proxy.test.mjs` (env block and Auto JB, quick retry
  on 429, proxy streaming, tool calls, fork config, fork patch checks).
  Existing TUI clone tests stay for the legacy modules: 98 tests.

# Changelog

## 0.4.3 - 2026-12-22

`/title` and `/update` are back in the TUI, in the same minimal OpenCode style.

- `/title`: reads the current session conversation, asks the model for a
  short title on a separate agent call (same environment block, identity and
  rotation; the request is not appended to the conversation) and renames the
  session. The new title shows at once in the top tab bar and in the sessions
  dialog. On an empty session it shows `session is empty: send a message
  first` and does not call the model. Listed in `/help` and `ctrl+p`
  (`Rename session`).
- Startup version check (`lib/updater.mjs`): once at TUI start it fetches
  `https://raw.githubusercontent.com/Tronko104/embercode/main/VERSION` (no
  auto-update, no auto-install, silent on errors). When a newer version
  exists, the home screen shows `/update per installare EmberCode vX`.
- `/update`: suspends the TUI (terminal restored so sudo can ask the
  password), downloads `https://github.com/Tronko104/embercode/archive/refs/heads/main.tar.gz`,
  extracts it into a temporary folder, runs `scripts/install.sh`, reinstalls
  the root helper with `sudo .../install-root-helper.sh` only if a file in
  the helper `FILES` changed or is missing (SHA-256 compare with
  `/usr/local/libexec/embercode`), checks the installed `VERSION`, cleans the
  temp folder and shows `EmberCode vX installed · restart embercode`. A
  network or download failure shows `update failed: ...` and changes
  nothing. It only touches EmberCode, never OpenCode. Listed in `/help` and
  `ctrl+p` (`Update EmberCode`).
- New `lib/title.mjs` and `lib/updater.mjs`; `lib/tui.mjs` wires the
  commands, the home-screen notice, suspend/resume for the installer and
  test hooks for the update/title functions.
- Tests: new `test/tui-title-update.test.mjs` and `test/updater.test.mjs`
  (version compare, startup check, tarball install in a temp folder, helper
  skip/changed cases, download and extract failures, version mismatch).
- Guard, providers, prompt, WARP/VPN Gate and rotation are unchanged. 93 tests.

## 0.4.2 - 2026-12-22

Faithful OpenCode 2.6.4 home screen and session view, verified against the
official binary in a PTY at 120x32.

- `lib/tui.mjs` rewritten to match OpenCode 2.6.4 (`anomalyco/opencode`
  v2.6.4, OpenTUI) cell for cell: full black background (`#080808`) with a
  monochrome palette, no sidebar, no panels; official block wordmark (left
  half grey, right half white bold) centred on the home screen; composer
  `min(75, cols-4)` centred with `#1c1c1c` interior, blue `┃` left border,
  `Ask anything… "Fix a TODO in the codebase"` placeholder and
  `Build · model · high` line (`Build` blue, `high` orange); `~` and
  `shift+tab agents  ctrl+p commands` under the box; version bottom right.
- Tab bar at the top when more than one session is open (active tab on a
  lighter background, `+ New session` when empty, inactive tabs grey).
- Session view: clean black transcript with a blue `┃` bar on user messages,
  plain markdown, grey reasoning with a faint left bar, compact tool rows
  with spinner and result line, muted notices, same composer at the bottom,
  compact permission panel (`[y] once [a] always [n] no`).
- Interactive keys: `ctrl+p` OpenCode command palette (`Search commands`,
  grouped entries, blue bar selection, type to filter), `shift+tab` cycles
  agent (Build/Plan), `/` inline autocomplete strip, Tab completion, and our
  commands (`/themes`, `/hop`, `/status`, `/clear`, `/sessions`, `/new`,
  `/models`, `/model`, `/autojb`, `/exit`, `/help`) in the same minimal
  dialog style.
- Guard lines reduced to one muted status line in the bottom-left corner
  (`● WARP <ip>` or `○ guard off`); rotation and auto JB stay in `/status`
  and transcript notices. Removed the sidebar, its shortcuts and `ctrl+x b`.
- `lib/themes.mjs`: default `opencode` palette set to the official v2 values
  (background `#080808`, panel `#1c1c1c`, text `#ffffff`, muted `#7f7f7f`,
  blue `#8787ff`, orange `#f5a742`); extra themes remain selectable from
  `/themes`.
- Tests: `test/tui.test.mjs` rewritten for the new layout (background and
  monochrome palette, wordmark, composer geometry, palette, slash
  autocomplete, session tabs, dialogs, permission panel, guard notice).
- Guard, providers, prompt and tools are unchanged. 75 tests.

## 0.4.1 - 2026-12-22

OpenCode TUI clone and the official OpenCode system prompt.

- `lib/tui.mjs` rebuilt from scratch as a clone of the official OpenCode TUI
  (OpenCode 2.6.4, OpenTUI): two-tone block wordmark on the home screen
  (EmberCode branding, OpenCode layout), transcript with user bar `▌`,
  markdown, reasoning and compact tool rows, rounded composer with the
  `build · model · context %` line, right sidebar (42 columns: session,
  workspace/branch, context, guard, model, shortcuts, version), inline
  permission box, compact tool rows and PgUp/PgDn scroll.
- New `lib/themes.mjs`: OpenCode theme palettes (default `opencode` v2 and
  `opencode-classic`, plus catppuccin, dracula, gruvbox, nord, tokyonight,
  one-dark, solarized, monokai, matrix). `/themes` opens a live preview
  picker; the choice is saved as `theme` in `~/.embercode/config.json`.
- OpenCode slash commands and dialogs: `/help`, `/models` (picker), `/model`,
  `/sessions`, `/new`, `/themes`, `/theme`, `/status`, `/clear`, `/hop`,
  `/autojb`, `/exit` (`/quit`, `/q`). Slash autocomplete with Tab.
- OpenCode keybinds: `ctrl+x` leader (`n` new, `l` sessions, `m` models,
  `t` themes, `b` sidebar toggle, `s` status, `q` exit), `esc` interrupt,
  `enter` send, `ctrl+j` newline, `ctrl+c` interrupt/clear/exit, `ctrl+d`
  exit, `pgup`/`pgdn` scroll. Input history with up/down.
- Guard lines (IP, WARP/VPN Gate, rotation, auto JB) are shown in the
  sidebar and footer with the same theme colours.
- `lib/agent.mjs`: removed the EmberCode identity and the "always answer in
  English" rule. The system prompt is now the official OpenCode v2 prompt
  (`system.txt` + tool guidance from `system-prompt.ts`), so the model
  behaves like OpenCode (answers in the user's language, presents itself as
  OpenCode, same tone). The auto JB prompt stays before the env block.
- `lib/opencode-envelope.mjs`: env block aligned to the official
  `instructions/builtins.ts`: `Today's date: ...`, `Here is some useful
  information about the environment you are running in:`, `<env>` with
  `Working directory`, `Workspace root folder` (git root), `Is directory a
  git repo`, `Platform`, `Prefer /tmp/opencode ...` inside `<env>`, plus the
  session-move worktree note. `withOpencodeEnvelope` does not add the block a
  second time when the system prompt already has one.
- Guard, providers, tools and installers are unchanged.
- 68 tests.

## 0.4.0 - 2026-12-21

WARP first, VPN Gate as the fallback exit: the guard now has two ways out.

- New `lib/vpngate.mjs`: reads the public VPN Gate server list (api/iphone),
  cleans each OpenVPN config (drops `redirect-gateway`, routes and DNS options,
  keeps remote/proto/cipher and the inline keys) and hands out untried servers.
- New guard exit in `lib/root-net.mjs`: up to 4 OpenVPN tunnels to different VPN
  Gate servers are opened at the same time on the host network; the first one
  that completes the handshake is moved into the namespace, gets the pushed
  `ifconfig` and a default route, is checked by the egress test, and the others
  are stopped. The race is what makes it practical: servers that refuse answer
  AUTH_FAILED after 7-8 s, good ones open in 2-7 s.
- `gateAfter` (default 2): the first hops rotate WARP; after that, the rotation
  asks for the VPN Gate exit. `gateAfter: 0` uses VPN Gate at the first limit.
  `gateHopTimeoutMs` (default 30000) gives a VPN Gate hop more time than a WARP
  hop. `limitBudgetMs` default 120000.
- The agent treats a timed-out hop (and the "bun transport failed: aborted" case
  of it) as a hop timeout and rotates, instead of crashing.
- If WARP does not come up at startup and `openvpn` is installed, a VPN Gate
  tunnel is tried. If VPN Gate cannot open a tunnel during a rotation, WARP is
  put back, so the guard is never left without a network.
- `openvpn` is a new optional dependency (Arch: `sudo pacman -S openvpn`);
  `embercode doctor` reports it. Without it only WARP is used.
- Tested in the VM: the guard switches to VPN Gate after 2 WARP hops, opens
  `219.100.37.246` and receives the gateway answer through that tunnel. Note:
  in the evening of 2026-12-21 the free gateway was answering 429 on almost
  every address tried, WARP and VPN Gate alike.
- 62 tests.

## 0.2.9 - 2026-12-21

Limit recovery that survives a repeated WARP address.

- The guard no longer gives up when WARP hands out the same IP again: it asks
  for another rotation (up to 3 per call) before reporting a failure.
- When a rotation still fails, the agent keeps trying while attempts remain
  instead of stopping on the first error. With 5-8 hops this means a few
  seconds to land on a clean Cloudflare address.
- Verified end to end on a real tunnel: a run that started on an already
  limited WARP IP did quick retry 1/2, 2/2, rotated once to a new address and
  answered `ok` in about 4 seconds of recovery.
- 53 tests.

## 0.2.8 - 2026-12-21

Faster recovery from the free gateway limit, measured on the real gateway.

- A 429 `FreeUsageLimitError` is now retried immediately (2 quick retries, 400 ms
  apart, each with a fresh client identity) before any IP rotation. The gateway
  often refuses one request and serves the next one, so most limits clear in
  under a second instead of waiting for a new tunnel.
- After the quick retries, the guard rotates the WARP identity and IP as before,
  then the quick retries are available again for the new IP.
- `hopTimeoutMs` default 14000 -> 6000 and `limitBudgetMs` 75000 -> 60000, so a
  broken hop cannot stall a turn for long.
- New config: `quickRetries` (default 2) and `quickRetryMs` (default 400).
- Measured here: the VM IP hit the limit (`retry-after` 3677 s), a fresh WARP IP
  answered 200 in 6 s, the direct IP kept getting 429.
- 53 tests.

## 0.2.7 - 2026-12-21

Free gateway requests now get real answers instead of `FreeUsageLimitError`.

- Root cause found: the OpenCode free gateway only serves requests that look like
  the official CLI. It checks the HTTP transport (TLS fingerprint: Node, curl and
  Python are refused, Bun is accepted), the headers (`User-Agent:
  opencode/latest/2.6.4/cli`, `x-opencode-client: cli`, derived `ses_` session id
  and project hash, `Authorization: Bearer public`), the system prompt (the official
  `<env>` block) and the tool definitions (official `read`, `edit`, `shell`,
  `write`).
- New `lib/opencode-envelope.mjs` + `lib/opencode-tools.mjs`: append the official
  environment block to the system prompt and add the official tool definitions to
  every opencode.ai request. Official tool names (`read`, `edit`, `shell`, `write`)
  are accepted as aliases of the EmberCode tools; `shell` still asks permission
  like `bash`.
- New `lib/bun-http.mjs` + `lib/bun-http-helper.mjs`: opencode.ai requests are sent
  through a bundled Bun subprocess with streaming; all other providers keep the
  normal fetch.
- `lib/identity.mjs`: wire headers now always use the official CLI user agent and
  client label; `Authorization: Bearer public` is always sent to opencode hosts.
- Installer downloads Bun 1.5.0 (pinned SHA-256) into `vendor/bun`.
- 51 tests.

## 0.2.6 - 2026-12-21

Limit rotation rebuilt from the Oobliterated reverse engineering notes.

- New `lib/identity.mjs`: random client fingerprint (`~/.embercode/fingerprint.json`:
  nonce, user agent, `oc-xxxxxx` client label, stamp) and derived wire headers
  for opencode.ai hosts (`ses_` session id, sha1 project id) with a fresh
  `#hop-N` seed for each limit hop.
- On a free usage limit the agent rotates its identity and the egress IP, forces
  `Authorization: Bearer public` for 15 minutes on quota errors, and retries up
  to 8 hops (`maxRotationsPerTurn`) inside a 75 s budget (`limitBudgetMs`) with a
  14 s timeout per hop (`hopTimeoutMs`).
- Config: `rotateIdentity` (default true), `maxRotationsPerTurn` 8,
  `limitBudgetMs` 75000, `hopTimeoutMs` 14000.
- New identity tests. 45 tests.

## 0.2.5 - 2026-12-21

Fixes found by a real end-to-end test on a clean VM (Debian 12, non-root user).

- Fix: `lib/cli.mjs` was only exporting `cliMain` and never calling it when
  started inside the network namespace. Guarded commands (`embercode`,
  `run`, `models`, `hop`, `doctor --net`) exited 0 without doing anything.
  It now runs `cliMain` when executed directly, and still does not run when
  imported by the launcher.
- Fix: `guard-resolv.conf` was mode 0600 root-owned, so the unprivileged CLI
  could not read it and DNS inside the guard failed. It is now 0644 (it only
  contains the two nameserver lines).
- Fix: on SIGTERM/SIGINT the root helper now kills the child, removes the
  namespace, the tunnel interface, the control socket and the temp folders.
- `install-online.sh` detects the package manager (pacman, apt, dnf, yum,
  zypper, apk) instead of assuming Arch.
- New tests for the CLI entry point and the resolv script. 39 tests.

## 0.2.4 - 2026-12-21

Fail-closed follow-ups from the v0.2.3 review.

- `stageVerifiedExecutable()` no longer falls back to `os.tmpdir()` for root:
  if no trusted temp base is available, it throws and the tunnel does not start.
- `isNoexecPath()` treats an unreadable `/proc/self/mountinfo` as unsafe, so
  `safeTempBase()` skips that folder instead of accepting it unchecked.
- `install-root-helper.sh` removes stale `.mjs` files from older versions so
  `/usr/local/libexec/embercode` matches the installed file list.
- New tests for the fail-closed paths. 37 tests.

## 0.2.3 - 2026-12-21

Small follow-ups from the v0.2.2 review.

- `safeTempBase()` now checks the mount options and skips folders mounted with
  `noexec` (for example `/run` on some systems), so the staged `wgcf` copy can
  always be executed. Falls back to `/var/tmp` or `/tmp`.
- New `scripts/uninstall-root-helper.sh` (or `uninstall.sh --root-helper` with
  sudo) removes the privileged helper from `/usr/local/libexec/embercode`.
  `uninstall.sh` reminds you that the helper is separate.
- New test for mount option parsing (longest mount point wins). 35 tests.

## 0.2.2 - 2026-12-21

Third-pass hardening of the root/user boundary.

- `guard-resolv.conf` is no longer created in `~/.embercode`: it lives in a
  root-owned private temp folder (`0700`), so the user cannot plant a symlink
  there. The static namespace script removes any stale entry, writes the file
  and bind-mounts it; no `chown` is needed.
- The control socket now lives in a root-owned folder (`/run`, mode `0711`:
  traversable by the user, not writable), so the user cannot remove or replace
  the socket after the check. The socket itself is still owned by the user
  (`0600`) and requires the per-run token.
- Root-owned temp folders and the staged `wgcf` copy use a fixed trusted base
  (`/run`, `/var/tmp` or `/tmp`, root-owned, not writable or sticky) instead of
  `os.tmpdir()`, so an inherited `TMPDIR` cannot redirect them.
- New tests for the trusted temp base, the root-owned socket folder and the
  resolv file location. 34 tests.

## 0.2.1 - 2026-12-21

Second-pass security hardening of the root/user boundary.

- Root-side commands (`ip`, `wg`, `mount`, `setpriv`, `unshare`, `bash`, `node`)
  are resolved only in fixed system folders and must be root-owned and not
  writable by group or others. The user's PATH is no longer passed to the root
  helper and every root-side child runs with a fixed PATH.
- The script run inside the mount namespace is now static: paths, ids and
  binaries are passed as positional arguments, never interpolated into shell
  code.
- `EMBERCODE_HOME` must be the user's existing private folder
  (`~/.embercode`, owned by the user, mode 0700). The helper never creates,
  chowns or chmods a user-supplied path; it only chowns the socket it created.
- `wgcf` is copied into a fresh root-owned private temp folder, verified there
  and executed from that copy, closing the check/use race on the user-writable
  file.
- The egress check runs the root-owned copy in
  `/usr/local/libexec/embercode/egress-check.mjs` and a root-owned node binary.
- File tools now resolve symlinks component by component with `lstat`, so
  dangling symlinks and symlink chains that point outside the folder are
  rejected.
- New tests for PATH handling, shell metacharacters in paths, untrusted
  `EMBERCODE_HOME`, wgcf swapping, dangling symlinks and static helper checks.

## 0.2.0 - 2026-12-21

Security and reliability hardening. No user-facing feature changed.

- The root helper now runs only from a root-owned, read-only copy in
  `/usr/local/libexec/embercode` (installed with
  `sudo ./scripts/install-root-helper.sh`). The launcher refuses to start the
  guard if the helper folder is missing, not owned by root, or writable by
  other users.
- `wgcf` is pinned to version 2.3.1. Downloads are verified against the
  pinned SHA-256 for amd64 and arm64. The root helper verifies the binary again
  before it runs as root.
- Egress verification now compares the real public IPv4 and IPv6 addresses
  measured on the host before the tunnel starts (not the local routing
  interface address). A leak fails the attempt.
- `embercode run` no longer approves shell commands automatically: bash is
  denied unless `autoApprove` is enabled in the config.
- File tools are confined to the working folder: `..`, absolute paths outside
  the folder and symlinks that point outside are rejected.
- The control socket is created in the user's private data folder (`0700`),
  owned by the user (`0600`), and every request must carry a random per-run
  token.
- The fallback provider now streams SSE incrementally instead of buffering the
  whole response.
- A generic HTTP 403 no longer triggers WARP rotation; only rate limits do.
- Added unit tests (Node test runner) and a GitHub Actions CI workflow.
- Version bumped to 0.2.0.

## 0.1.0

- First public version: terminal coding agent, isolated network namespace with
  WARP, rotation on free limits, fallback provider, TUI and CLI.
