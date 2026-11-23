# Running the bot on an Ubuntu cloud server (Oracle Cloud Always Free)

This puts the bot on a computer in the cloud that runs 24/7, so it keeps paper trading
when your laptop is off. It is still **paper trading only: no wallet, no real money.**

Lines in grey boxes are commands. You type (or paste) them exactly, then press Enter.
`YOUR-SERVER-IP` means the "Public IP address" shown on your Oracle instance page.

## Two things to know first

- **Your Oracle SSH key file** (it looks like `ssh-key-2026-xx-xx.key`) is the key to your
  server. Keep it in a safe folder. Never share it, and never paste its contents to anyone,
  including Claude.
- **Your password travels unencrypted when you open the site with plain `http://`.**
  Someone snooping on the same Wi-Fi could read it. That's why step 7 has a safer option
  (Option A) that needs no open internet port at all. Start with Option A.

## 1. Make a package of the bot (on your laptop)

Open PowerShell in the bot folder (`C:\Users\ADMIN\meme-bot`) and run:

```
git archive -o meme-bot.zip HEAD
```

This packs only the committed code. Your password file (`private.env`) and the `data`
folder are **not** included. That's on purpose.

## 2. Copy it to the server (on your laptop)

```
scp -i C:\path\to\ssh-key.key meme-bot.zip ubuntu@YOUR-SERVER-IP:~
```

## 3. Log in to the server (on your laptop)

```
ssh -i C:\path\to\ssh-key.key ubuntu@YOUR-SERVER-IP
```

From now on, every command runs **on the server**, until step 7.

## 4. Install Node.js, unpack the bot, set the clock

```
sudo apt-get update
sudo apt-get install -y unzip curl git
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
mkdir -p ~/meme-bot && unzip -o ~/meme-bot.zip -d ~/meme-bot
sudo timedatectl set-timezone Africa/Johannesburg
```

The last line matters: the "stop after a 10% loss in one day" rule uses the server's
clock to decide when a new day starts. Without it the server would use UK time (UTC).

## 5. Create the private settings file (password)

```
cd ~/meme-bot
cp private.env.example private.env
nano private.env
```

In the editor:
- Change `BOT_PASSWORD=` to a long password of your own. You can reuse your laptop
  password, or pick a new one.
- For **Option A** (safest, step 7), leave `HOST=127.0.0.1`.
  For **Option B**, change it to `HOST=0.0.0.0`.

Save with **Ctrl + O**, then **Enter**, then exit with **Ctrl + X**. Next, make the file
readable only by you:

```
chmod 600 private.env
```

Test it once:

```
node server.js
```

You should see "Password login is ON". Press **Ctrl + C** to stop it.

## 6. Keep it running after crashes and reboots

This registers the bot as a system service: Ubuntu starts it at boot. It runs the
**keeper** (`keeper.js`), which starts the bot, restarts it after a crash, and also restarts
it if it ever freezes completely (no "I'm alive" signal for 3 minutes). systemd in turn restarts
the keeper if needed. The bot also restarts itself once a day at 04:30 to clear memory build-up.

```
sudo tee /etc/systemd/system/meme-bot.service > /dev/null <<'EOF'
[Unit]
Description=Meme coin paper-trading bot
After=network-online.target
Wants=network-online.target

[Service]
User=ubuntu
WorkingDirectory=/home/ubuntu/meme-bot
ExecStart=/usr/bin/node keeper.js
Restart=always
RestartSec=10
KillMode=mixed
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now meme-bot
sudo systemctl status meme-bot
```

It should say **active (running)** in green. Press **q** to leave that screen.

**Keep the system's own logs small** (the bot's own logs are in `~/meme-bot/data/logs`: kept
7 days, at most 100 MB, deleted automatically):

```
sudo mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=100M\n' | sudo tee /etc/systemd/journald.conf.d/size.conf
sudo systemctl restart systemd-journald
```

**Already set up with the older version of this step?** Run the whole `sudo tee ...` block above
again (it replaces the old one), then `sudo systemctl daemon-reload && sudo systemctl restart meme-bot`.

## 7. Open the website

**Option A — safest (recommended): a private tunnel. No open port, password never on the open internet.**
Keep `HOST=127.0.0.1` on the server. On your **laptop**, open a new PowerShell window and run:

```
ssh -i C:\path\to\ssh-key.key -N -L 3001:localhost:3000 ubuntu@YOUR-SERVER-IP
```

Leave that window open, then go to **http://localhost:3001** in your browser. (Port 3001
is used so it doesn't clash with the bot on your laptop, which uses 3000.)

**Option B — open on the internet (any device, e.g. your phone).**
Set `HOST=0.0.0.0` in `private.env`, then run `sudo systemctl restart meme-bot`. Now open
the port in **two** places:

1. On the Oracle website: Instance → Subnet → Security List → **Add Ingress Rule**:
   Source CIDR `0.0.0.0/0`, IP Protocol `TCP`, Destination port `3000`.
2. On the server:
   ```
   sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 3000 -j ACCEPT
   sudo netfilter-persistent save
   ```

Then go to **http://YOUR-SERVER-IP:3000**. The bot refuses to start in this mode if no
password is set. After 5 wrong passwords from one address, that address is locked out
for 15 minutes.

## 8. Weekly backup to GitHub (a token for the server)

Every week, after the Lab runs, the bot backs up its reports, trades and a compact Recorder
export to your **separate, private** GitHub repository `meme-bot-backups`. (You created it
when the backup was first set up on the laptop. If not, see "Creating the backup repository"
below.) On the laptop it uses your normal GitHub sign-in. The server has no such sign-in, so
it needs a **token**: a password that can do only one thing, which is write to `meme-bot-backups`.

**Make the token (in your browser, on the laptop):**

1. Go to **https://github.com/settings/personal-access-tokens/new**
   (or: your picture top right → **Settings** → **Developer settings** → **Personal access
   tokens** → **Fine-grained tokens** → **Generate new token**).
2. **Token name:** `meme-bot server backup`
3. **Expiration:** choose **Custom** and pick a date after you're back, e.g. **31 March 2027**.
   (When it expires, backups stop working and the Paper Trading page shows "last try failed".)
4. **Resource owner:** your own account.
5. **Repository access:** choose **Only select repositories**, then pick **meme-bot-backups**
   only. Do **not** pick the code repository or "All repositories".
6. **Permissions** → **Repository permissions** → **Contents** → set to **Read and write**.
   Leave everything else as it is. GitHub adds "Metadata: Read-only" by itself; that's normal.
7. Click **Generate token**. Copy the token (it starts with `github_pat_`). GitHub shows it
   **only once**. Don't save it in a file on the laptop and don't send it to anyone,
   including Claude. Paste it straight into the server in the next step.

**Put it on the server (on the server):**

```
cd ~/meme-bot
nano private.env
```

Add these two lines at the end. Put your own token after the `=`, and your GitHub name (the
name in your code repository's address, e.g. `github.com/YOUR-GITHUB-NAME/meme-bot`) in the
second line:

```
BACKUP_GITHUB_TOKEN=github_pat_paste-your-token-here
BACKUP_REPO=YOUR-GITHUB-NAME/meme-bot-backups
```

Save with **Ctrl + O**, **Enter**, then exit with **Ctrl + X**. Then run:

```
chmod 600 private.env
sudo systemctl restart meme-bot
```

**Test it:** open the Paper Trading page (step 7), scroll to **Backup**, and press **Back up now**.
After a minute or two it should show "Last successful backup: <today's time>", signed in
with "token from private.env". If it says the token was not accepted, make a new one
(steps 1-7) and replace the line in `private.env`.

The token is only read from `private.env`. It is never written to the backup, the logs or
the page. To stop the server's backups at any time, delete the token on the GitHub page from
step 1 (**Delete**).

**Creating the backup repository (only if it doesn't exist yet):** on github.com click **+**
(top right) → **New repository** → Repository name `meme-bot-backups` → choose **Private** →
leave "Add a README", ".gitignore" and "license" **off** → **Create repository**.

## 9. Final check before you leave

Run this on the server once everything is set up:

```
cd ~/meme-bot && npm run check-ready
```

It tests the programs, settings and safety rules, the password, disk space and memory, every data
source and its backup, the clock, the GitHub backup sign-in, the automatic start, and it runs
the self-repair simulations (a dead data source, frozen parts, a full disk). At the end it says
**READY** or **NOT READY**, and for every FAIL line what to do. Fix the FAIL lines and run it
again until it says READY. WARN lines are worth a look but don't stop the bot.

## Everyday commands (on the server)

| What | Command |
|---|---|
| Is it running? | `sudo systemctl status meme-bot` |
| See live messages | `tail -f ~/meme-bot/data/logs/bot-$(date +%F).log` (Ctrl + C to leave) |
| Is everything ready to run alone? | `cd ~/meme-bot && npm run check-ready` (PASS/FAIL list, 3-5 minutes) |
| Restart (e.g. after changing the password) | `sudo systemctl restart meme-bot` |
| Stop it | `sudo systemctl stop meme-bot` |
| Stop it from starting at boot | `sudo systemctl disable meme-bot` |

## Updating to a newer version of the bot

Repeat steps 1 and 2 on your laptop, then run this on the server:

```
unzip -o ~/meme-bot.zip -d ~/meme-bot && sudo systemctl restart meme-bot
```

Your `private.env` and the `data` folder (trades and wallet history) are kept, because
the package never contains them.
