# tgReadBot

tgReadBot sends up to 10 personalized YouTube Home links to your private Telegram chat at 00:00, 08:00, and 16:00 Asia/Tehran time. Each link gets its own message with a Telegram preview. The bot preserves YouTube's recommendation order, includes regular videos and archived streams, and filters out Shorts, active and upcoming streams, and non-video cards. A recommendation may appear in successive digests.

## Develop on Windows

Install Node.js 24 and run `npm ci` and `npm test` from the repository. Create the bot with Telegram's BotFather. Open its private chat, send a message, and inspect that update with Telegram's `getUpdates` method before starting the service. Use the update's `message.from.id` as the account ID and `message.chat.id` as the chat ID. In PowerShell 7, configure the environment and start the bot.

```powershell
$env:TELEGRAM_BOT_TOKEN = Read-Host 'Telegram bot token' -MaskInput
$env:TELEGRAM_OWNER_ID = Read-Host 'Telegram account ID'
$env:TELEGRAM_CHAT_ID = Read-Host 'Private chat ID'
$env:STATE_DIR = Join-Path $env:LOCALAPPDATA 'tgreadbot'
$env:CREDENTIAL_KEY = node -p "require('node:crypto').randomBytes(32).toString('base64')"
npm start
```

The key above is for a fresh local state directory. Keep that key in your local secret store and reuse it with the same database on later runs. Use a separate bot token for local development if the VPS service is already running. A token can have only one polling process, and any existing webhook for that token must be removed before running the bot.

## Deploy to panco-server with Git and PM2

Publish the initial commit from your Windows checkout.

```powershell
git add -- .gitignore README.md package.json package-lock.json src test deploy
git commit -m "Add Feedgram bot"
git branch -M main
git remote add origin git@github.com:Mohireza1/feedgram.git
git push -u origin main
```

On the VPS, use an SSH key with read access to the repository. The VPS runs PM2 and has an Xray HTTP proxy on `127.0.0.1:10809`. Check that the proxy can reach both services before deployment.

```sh
ssh panco-server
for url in https://www.youtube.com/tv https://api.telegram.org/; do
  curl --noproxy '' --proxy http://127.0.0.1:10809 --connect-timeout 8 --max-time 15 \
    -sS -o /dev/null -w '%{http_code} %{url_effective}\n' "$url" || exit 1
done
git clone --branch main git@github.com:Mohireza1/feedgram.git "$HOME/feedgram"
cd "$HOME/feedgram"
```

PM2 expects an official Node.js 24 binary at `~/.local/share/tgreadbot/node24/bin/node`. On this VPS, the checksummed runtime is already staged. From the VPS shell, link it into place on first setup and verify that it has SQLite and the Tehran time zone.

```sh
install -d -m 0700 "$HOME/.local/share/tgreadbot"
test -e "$HOME/.local/share/tgreadbot/node24" ||
  ln -s "$HOME/tgreadbot-runtime.jtyekH/node-v24.24.0-linux-x64" "$HOME/.local/share/tgreadbot/node24"
export PATH="$HOME/.local/share/tgreadbot/node24/bin:$PATH"
node --version
node -e 'const {DatabaseSync}=require("node:sqlite"); new DatabaseSync(":memory:").close(); console.log(new Intl.DateTimeFormat("en",{timeZone:"Asia/Tehran"}).resolvedOptions().timeZone);'
npm ci --omit=dev
```

Keep the bot settings in the single PM2 environment file, outside the Git checkout.

```sh
install -d -m 0700 "$HOME/.config/tgreadbot"
(umask 077; touch "$HOME/.config/tgreadbot/bot.env")
chmod 600 "$HOME/.config/tgreadbot/bot.env"
nano "$HOME/.config/tgreadbot/bot.env"
```

Set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_OWNER_ID`, and `TELEGRAM_CHAT_ID` in that file. Add `CREDENTIAL_KEY` using the output of the command below the first time only. Keep the existing key when updating the app because it decrypts the saved YouTube session.

```sh
node -p "require('node:crypto').randomBytes(32).toString('base64')"
```

Once `bot.env` contains all four settings, start the PM2 app.

```sh
TGREADBOT_HTTPS_PROXY=http://127.0.0.1:10809 pm2 startOrRestart deploy/ecosystem.config.cjs --only tgreadbot --update-env
pm2 status tgreadbot
```

For later releases, push the changes to `main` from Windows, then run these commands on the VPS. Each step must succeed before the next one runs.

```sh
cd "$HOME/feedgram" &&
  git pull --ff-only origin main &&
  PATH="$HOME/.local/share/tgreadbot/node24/bin:$PATH" npm ci --omit=dev &&
  TGREADBOT_HTTPS_PROXY=http://127.0.0.1:10809 pm2 startOrRestart deploy/ecosystem.config.cjs --only tgreadbot --update-env
```

If the VPS is configured to run `pm2 resurrect` on boot, run `pm2 save` after confirming the app is online. That command saves the whole current PM2 process list.

## Deploy with systemd on another Debian 11 host

The service needs an x86-64 or arm64 system with outbound HTTPS to YouTube and Telegram. Before installation, check the VPS runtime and verify that PID 1 is systemd.

```sh
. /etc/os-release
printf '%s %s\n' "$ID" "$VERSION_ID"
uname -m
uname -r
getconf GNU_LIBC_VERSION
ps -p 1 -o comm=
for url in https://www.youtube.com/ https://www.youtube.com/tv https://api.telegram.org/; do
  curl -sS -o /dev/null --connect-timeout 8 --max-time 15 -w '%{http_code}\n' "$url" || exit 1
done
```

Use the HTTP codes as a DNS, TCP, and TLS preflight. The authenticated checks below verify service access. The systemd unit requires systemd as PID 1.

Install the official Node.js 24 Linux binary. The following example uses 24.24.0, which was tested on Debian 11 x86-64 with kernel 4.19 and glibc 2.31. Use a current patched Node.js 24 release for a new installation.

```sh
(
  set -eu
  node_version=v24.24.0
  case "$(uname -m)" in
    x86_64) node_arch=x64 ;;
    aarch64) node_arch=arm64 ;;
    *) printf '%s\n' 'Expected an x86-64 or arm64 host' >&2; exit 1 ;;
  esac
  runtime_tmp=$(mktemp -d)
  trap 'rm -rf -- "$runtime_tmp"' EXIT
  cd "$runtime_tmp"
  archive="node-$node_version-linux-$node_arch.tar.xz"
  release="https://nodejs.org/dist/$node_version"
  curl -fSLO "$release/SHASUMS256.txt"
  curl -fSLO "$release/$archive"
  awk -v file="$archive" '$2 == file' SHASUMS256.txt | sha256sum -c -
  tar -xJf "$archive"
  sudo test ! -e /opt/nodejs
  sudo mv "${archive%.tar.xz}" /opt/nodejs
  sudo chown -R root:root /opt/nodejs
)
/opt/nodejs/bin/node --version
/opt/nodejs/bin/node -e 'const {DatabaseSync}=require("node:sqlite"); const db=new DatabaseSync(":memory:"); console.log(db.prepare("select sqlite_version() as version").get().version); console.log(new Intl.DateTimeFormat("en",{timeZone:"Asia/Tehran"}).resolvedOptions().timeZone);'
```

Clone the Git repository into `/opt/tgreadbot` using an account with repository access. Install from the lockfile with Node.js 24 and give the service a dedicated user.

```sh
sudo useradd --system --user-group --home-dir /var/lib/tgreadbot --shell /usr/sbin/nologin tgreadbot
cd /opt/tgreadbot
sudo env PATH="/opt/nodejs/bin:/usr/bin:/bin" npm ci --omit=dev
sudo chown -R root:root /opt/tgreadbot
sudo install -d -m 0700 /etc/tgreadbot
sudo sh -c 'umask 077; test -e /etc/tgreadbot/tgreadbot.env || touch /etc/tgreadbot/tgreadbot.env'
sudoedit /etc/tgreadbot/tgreadbot.env
```

Set these entries in the root-owned, mode-0600 environment file.

| Variable | Value |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | BotFather token |
| `TELEGRAM_OWNER_ID` | Owner's Telegram account ID |
| `TELEGRAM_CHAT_ID` | Owner's private chat ID with the bot |
| `CREDENTIAL_KEY` | Stable base64 encoding of 32 random bytes. Generate it with `/opt/nodejs/bin/node -p "require('node:crypto').randomBytes(32).toString('base64')"`. |
| `YOUTUBE_OAUTH_ENABLED` | Defaults to `true`. Set `false` if the device flow cannot reach personalized Home from the VPS. |

The unit sets `STATE_DIR=/var/lib/tgreadbot` and systemd creates that directory with access restricted to the service account. Back up the database together with access to the existing encryption key through your secret store.

```sh
sudo install -m 0644 /opt/tgreadbot/deploy/tgreadbot.service /etc/systemd/system/tgreadbot.service
sudo systemd-analyze verify /etc/systemd/system/tgreadbot.service
sudo systemctl daemon-reload
sudo systemctl enable --now tgreadbot.service
sudo systemctl status tgreadbot.service
sudo journalctl -u tgreadbot.service -n 50 --no-pager
```

## Verify on the VPS

1. Send `/login` from the configured private chat. Open the verification URL returned by Google and approve the displayed code. Send `/now` and confirm the digest matches the eligible items in the authenticated Home response in order. Check `/status` for the auth method and result. Record device approval and personalized Home access as separate observations.
2. Restart the service with `pm2 restart tgreadbot` or `sudo systemctl restart tgreadbot`, depending on the host. Request another digest and check that OAuth is available without a new device code. Once the cached access token expires, request another digest and verify that the refresh also succeeds. Record the restart and refresh outcomes separately.
3. Upload a Netscape-format `cookies.txt` as a document from your private chat. The file may be up to 256 KiB. It passes through Telegram and the bot attempts to delete the message after download. Use `YOUTUBE_OAUTH_ENABLED=false` and restart the test instance to exercise cookies independently. Confirm `/status` identifies cookies as the active method and `/now` yields personalized links. With cookie mode active on a test instance, invalidate the session, trigger one recovery prompt with `/now`, upload fresh cookies, and confirm the pending digest resumes. Keep cookie mode enabled if device OAuth cannot fetch personalized Home from the VPS.
4. Check the next slot with `/status`. Let the service run through that boundary, and confirm the chat receives the links as separate messages with previews. Check a second slot with recurring recommendations when possible.

Record the host, timestamp, auth method, and verdict for each check. Record video IDs or order when comparing feeds, and keep credential and Telegram API response bodies out of the acceptance notes.
