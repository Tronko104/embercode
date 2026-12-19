# EmberCode: architettura e flusso

## Perché esiste

I modelli gratuiti di OpenCode passano dal gateway `opencode.ai/inference`. Il limite gratuito non è per account: è contato per blocco di indirizzo d'uscita (un `/32` IPv4 o un `/64` IPv6) e per worker Cloudflare. Il gateway accetta richieste anonime (nessuna API key) e rifiuta con HTTP 429 e `FreeUsageLimitError`.

EmberCode prende i tre punti che nella pratica fanno funzionare o fallire gli altri progetti (OpenHop, LarpCode, opencode-bypass, opencode-hop):

1. **l'IP reale non deve mai uscire**;
2. **al limite si reagisce a livello di trasporto**, ruotando l'uscita e ripetendo la richiesta, invece di sperare che la TUI accetti un "continue" digitato;
3. **la base resta piccola e nostra**, per poterla sistemare quando il gateway cambia.

## Componenti

```
bin/embercode              launcher (bash): passa tutto a lib/launcher.mjs
lib/launcher.mjs           decide comando; scarica wgcf, chiede sudo, avvia il root helper
lib/root-helper.mjs        (root, via sudo) crea namespace + tunnel WARP, controlla la rotazione, lancia la CLI
lib/egress-check.mjs       controllo IP eseguito dentro il namespace
lib/warp.mjs               wgcf (registrazione WARP), profili, verifica IP
lib/guard-ctx.mjs          lato CLI: parla col root helper per /hop e rotazioni automatiche
lib/cli.mjs                comandi: TUI, run, models, hop, --guard-self-test
lib/agent.mjs              loop dell'agente, tool call, rotazione/fallback
lib/provider.mjs           client OpenAI-compatibile: streaming SSE, tool call, errori
lib/tools.mjs              read_file, write_file, edit_file, list_dir, grep, bash
lib/tui.mjs                interfaccia da terminale
scripts/install.sh         installazione in ~/.local
bin/wgcf                   scaricato al primo avvio (non nel pacchetto)
```

## Flusso all'avvio

1. `embercode` → `bin/embercode` → `lib/launcher.mjs`.
2. Comandi locali (`--version`, `help`, `doctor`) non aprono tunnel e non parlano con OpenCode.
3. Per TUI, `run`, `models`, `hop`:
   - verifica i comandi di sistema (`ip`, `wg`, `sudo`), scarica `wgcf` se manca;
   - `sudo -v` chiede la password (una volta) e poi lancia `sudo -n env ... node lib/root-helper.mjs ...`.
4. `root-helper.mjs`, come root:
   - legge l'IP locale dal routing (baseline, nessun traffico in rete);
   - crea il network namespace `embercode-<pid>-<rand>` con `ip netns add`;
   - registra una **nuova identità WARP** con `wgcf`, risolve l'endpoint e crea l'interfaccia WireGuard nella **rete di casa** (init namespace) con `ip link add ... type wireguard` + `wg setconf`;
   - sposta l'interfaccia nel namespace isolato (`ip link set ... netns NS`): da questo momento il socket UDP cifrato del tunnel vive nella rete di casa (ha connettivita'), mentre l'interfaccia e i pacchetti in chiaro stanno solo nel namespace;
   - configura nel namespace indirizzi WARP, MTU, `up`, rotte default e `lo`; niente altre interfacce;
   - verifica l'IP d'uscita eseguendo `egress-check.mjs` dentro il namespace come utente normale: se coincide con l'IP di casa il tentativo fallisce e si rifà (fino a 3);
   - avvia un socket di controllo (solo per l'utente, `chmod 666`) per le richieste di rotazione;
   - lancia la CLI nel namespace: `ip netns exec NS unshare --mount bash -c '... mount --bind resolv.conf /etc/resolv.conf; exec setpriv --reuid UID --regid GID --init-groups node lib/cli.mjs ...'`;
   - aspetta la fine della CLI, poi `ip netns del NS` e rimuove il socket.
5. All'uscita il kernel distrugge namespace, interfaccia e tunnel. Non c'è niente da spegnere e non esiste una VPN di sistema.

### Perché non un semplice `unshare --net`

Un network namespace nuovo nasce vuoto: solo `lo`. Un tunnel WireGuard creato lì dentro avrebbe il proprio socket UDP senza alcuna rete fisica da cui uscire (loop su se stesso). Per questo l'interfaccia nasce nella rete di casa e viene spostata dopo: è lo stesso metodo che si usa per mettere una VPN dentro il namespace di un container. Serve root, quindi `embercode` chiede `sudo` una volta per sessione.

## Flusso di un turno

1. L'agente riceve il messaggio e manda `POST /inference/openai/v1/chat/completions` (stream SSE) con header `User-Agent: opencode/<versione>`, `x-opencode-client: opencode`, id sessione/progetto, e **nessuna** Authorization.
2. Lo stream viene letto come SSE: `delta.reasoning_content` → ragionamento, `delta.content` → testo, `delta.tool_calls` → chiamate assemblate.
3. I tool vengono eseguiti in locale (solo `bash` chiede permesso) e i risultati tornano come messaggi `role: tool`.
4. Se arriva 429 / `FreeUsageLimitError`:
   - la CLI chiede la rotazione al root helper sul socket di controllo;
   - il helper registra una nuova identità WARP, ricrea l'interfaccia (nasce in init ns, viene spostata nel namespace) e risponde;
   - la CLI verifica da sola l'IP d'uscita: deve essere nuovo e diverso da quello di casa;
   - la richiesta viene ripetuta dall'inizio dello step, fino a `maxRotationsPerTurn` per turno (default 5).
5. Se la rotazione non riesce e il fallback è configurato, la richiesta va al provider OpenAI-compatibile di riserva.
6. Quando il modello risponde senza tool call, il turno finisce.

## Cosa raccontano i progetti studiati

| Progetto | Pezzo buono | Pezzo fragile |
| --- | --- | --- |
| OpenHop | proxy locale solo per OpenCode + rotazione WARP + fail-closed, test in chat nascosta | legge il log con regex, digita "continue" |
| Opencode Unlimited / opencode-bypass | rotazione `/64` WARP, Tor, auto-continue | Windows-first, tastiera simulata |
| opencode-hop | pool di account/key gratuiti ruotati per richiesta | multi-account da mantenere |
| LarpCode / olliEcode | prompt Auto JB separato, fallback provider, reset locale | fork fermo, app solo Windows, reset identità che senza cambio IP non basta |
| opencode-free-bridge | identità wire derivata dal commit di OpenCode | non ruota l'IP |

EmberCode prende: **guardia di rete propria a livello di namespace**, **rotazione a livello di richiesta**, **fallback**, **Auto JB come opzione separata**. Lascia fuori: lo scraping del log di OpenCode, l'iniezione di tasti, la dipendenza da un fork abbandonato.

## Note su Arch Linux

- I file scritti dai tool dell'agente restano di proprietà dell'utente reale: la CLI gira come utente normale dentro un namespace di rete di root.
- I comandi `bash` dell'agente ereditano il namespace di rete: passano da WARP come l'agente.
- `ip netns exec` richiede `iproute2`; `setpriv` arriva con `util-linux`.
- Se un giorno `wireguard-tools` desse problemi, il kernel di Arch ha gia' il supporto WireGuard attivo: `embercode doctor` controlla `ip` e `wg`.

## Test

- `node --test test/*.test.mjs`: unità su parser SSE, errori di limite, rotazione, fallback, permessi, tool, profili WARP.
- `embercode doctor --net`: collaudo del tunnel reale (solo su macchina con ip/wg/sudo).
- TUI e agente sono testati in una pty con un server finto.
