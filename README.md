# EmberCode CLI

Agente di programmazione da terminale per Linux, con una guardia di rete davanti: quando scrivi `embercode`, prima che l'app parta, il traffico viene chiuso dentro un tunnel WireGuard verso Cloudflare WARP in un network namespace isolato. L'IP di casa non tocca mai il gateway dei modelli, e quando chiudi non resta niente appeso.

Versione 0.1.0: solo CLI/TUI da terminale, pensata per Arch Linux.

## Cosa fa

- **TUI da terminale**: chat con l'agente, streaming di testo e ragionamento, tool call visibili, permessi per i comandi bash, comandi slash.
- **Guardia di rete all'avvio**: `embercode` crea un network namespace nuovo e ci porta dentro l'agente solo dopo aver alzato un tunnel WARP funzionante. Se il tunnel non sale, non parte nulla.
- **Metodo corretto**: l'interfaccia WireGuard nasce nella rete di casa (cosi' il socket cifrato del tunnel ha connettivita'), viene configurata li' e poi spostata nel namespace isolato, che ha solo `lo` e il tunnel. L'agente (e i suoi comandi) girano nel namespace come utente normale, senza alcuna interfaccia reale.
- **Fail-closed**: se il tunnel cade, nel namespace non c'è route e nessun traffico esce con l'IP vero. Il DNS dentro il namespace punta a 1.1.1.1 tramite un bind mount privato.
- **Kill automatico**: alla chiusura il namespace viene distrutto dal kernel e con lui tunnel, mount e processo di guardia. Nessuna VPN di sistema da spegnere.
- **Rotazione su limite**: quando il gateway gratuito risponde `FreeUsageLimitError` / 429, il processo di guardia registra una nuova identità WARP (nuovo /64), ricrea il tunnel e la richiesta viene ripetuta da sola. Niente "continue" digitato finto.
- **Modelli gratuiti di OpenCode**: usa il gateway anonimo di OpenCode (`https://opencode.ai/inference/openai/v1`), senza account e senza API key. La lista dei modelli viene filtrata dal vivo (prezzo 0 e supporto tool).
- **Fallback**: se la rotazione non basta o non è disponibile, si può configurare un provider OpenAI-compatibile di riserva.
- **Auto JB**: interruttore separato (spento di default) che aggiunge un prompt extra al system prompt.
- **Diagnostica**: `embercode doctor` e `embercode doctor --net`.

## Dipendenze

- Node.js >= 20
- `iproute2` (`ip`), `wireguard-tools` (`wg`), `sudo`, `util-linux` (`setpriv`), `curl` (solo per scaricare `wgcf` al primo avvio)
- `wgcf` viene scaricato in automatico dentro `bin/wgcf` al primo avvio

Su Arch Linux:

```bash
sudo pacman -S nodejs npm iproute2 wireguard-tools sudo util-linux curl
```

Al primo avvio di un comando con guardia, `sudo` chiede la password: serve a creare il network namespace e l'interfaccia WireGuard. La chiede una volta per sessione.

## Installazione

```bash
tar -xzf embercode-cli-0.1.0.tar.gz
cd embercode-cli-0.1.0
./scripts/install.sh
```

Lo script copia tutto in `~/.local/share/embercode` e crea il symlink `~/.local/bin/embercode` (senza sudo).

## Uso

```bash
embercode                 # TUI nella cartella corrente
embercode ~/progetti/app  # TUI in una cartella specifica
embercode run "sistema il bug in main.ts"   # un colpo solo, stampa il risultato
embercode models          # elenca i modelli gratuiti (passa dalla guardia)
embercode hop             # ruota il tunnel e cambia IP
embercode doctor          # controlla dipendenze, config e permessi
embercode doctor --net    # test completo: IP dentro vs fuori, gateway raggiungibile
```

### Comandi dentro la TUI

| Comando | Cosa fa |
| --- | --- |
| `/help` | aiuto |
| `/models` | elenca i modelli gratuiti |
| `/model <id>` | cambia modello |
| `/hop` | cambia IP ruotando WARP |
| `/autojb on\|off` | accende o spegne il prompt extra |
| `/status` | stato di sessione, guardia, modello |
| `/clear` | svuota la conversazione |
| `/quit` | esce |

Tasti: Invio invia, PgSu/PgGiù scorrono, Ctrl+C interrompe il turno (o cancella la riga, o esce), Ctrl+D esce. Per i comandi `bash` l'agente chiede permesso: `y` una volta, `a` sempre in questa sessione, `n` nega.

## Configurazione

`~/.embercode/config.json`:

```json
{
  "model": "deepseek-v4.1-flash-free",
  "maxSteps": 40,
  "autoApprove": false,
  "rotateOnLimit": true,
  "maxRotationsPerTurn": 5,
  "autoJailbreak": { "enabled": false, "prompt": "" },
  "fallback": { "enabled": false, "baseURL": "", "apiKey": "", "model": "" }
}
```

## Sicurezza e limiti dichiarati

- `embercode` parla con Cloudflare (api.cloudflareclient.com, engage.cloudflareclient.com) e con `api.ipify.org` per verificare l'uscita; `wgcf` viene scaricato da GitHub al primo avvio.
- La registrazione WARP esce con l'IP vero verso Cloudflare, mai verso OpenCode. Da quando il tunnel é su, tutto il traffico dell'agente (gateway OpenCode, DNS, comandi bash dell'agente) passa da WARP.
- Tutto quello che fa il processo di guardia e' visibile e commentato in `lib/root-helper.mjs`: crea namespace e interfaccia, configura il tunnel, gestisce la rotazione, distrugge tutto all'uscita.
- Il gateway gratuito di OpenCode è anonimo e conta per indirizzo di uscita: questa è la ragione della guardia e della rotazione. Usalo in modo personale.
- L'auto JB è un prompt in più: non tocca la parte rete.

## Sviluppo

```bash
node --test test/*.test.mjs
EMBERCODE_NO_GUARD=1 EMBERCODE_BASE_URL=http://127.0.0.1:8765/v1 ./bin/embercode run "ciao"
```

`EMBERCODE_NO_GUARD=1` salta la guardia: serve solo per sviluppo e test, lo stampa in chiaro.

## Disinstallazione

```bash
~/.local/share/embercode/scripts/uninstall.sh            # toglie CLI e symlink, tiene ~/.embercode
~/.local/share/embercode/scripts/uninstall.sh --purge    # toglie anche ~/.embercode
```
