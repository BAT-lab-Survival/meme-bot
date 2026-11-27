# The bot's cloud server: what was set up, and how to use it

The bot runs 24/7 on an Oracle Cloud "Always Free" server. It is still **paper trading only:
no wallet, no real money.** This file records exactly what was done on 27 Nov 2026, so it can
be repeated on a new server if ever needed.

| | |
|---|---|
| Server | Oracle Cloud, Ubuntu 22.04, shape VM.Standard.E2.1.Micro (1 GB memory + 2 GB swap) |
| Address | `145.241.188.214`, user `ubuntu` |
| Key on the laptop | `C:\Users\ADMIN\.ssh\oracle-meme-bot.key` (only your Windows user may read it) |
| Short name | `memebot` (set in `C:\Users\ADMIN\.ssh\config`, so `ssh memebot` is enough) |
| Bot folder on the server | `/home/ubuntu/meme-bot` |
| Time zone | Africa/Harare (the "10% loss in one day" rule uses this clock) |
| Node.js | v26 (same major version as the laptop), from NodeSource |

**Never share the key file or paste its contents to anyone, including Claude.**

## How to check on the bot (from the laptop)

**See the website:** open PowerShell and run this one command, leave the window open:

```
ssh -N -L 3001:localhost:3000 memebot
```

Then open **http://localhost:3001** (token list) or **http://localhost:3001/paper** (paper
trading, Lab, Backup, System) and log in with your website password. Close the window (or
Ctrl + C) to close the tunnel. The website is **not** open to the internet; only this tunnel reaches it.

**Log in to the server:** `ssh memebot`. Useful commands there:

| What | Command |
|---|---|
| Is it running? | `systemctl status meme-bot` (q to leave) |
| Live messages | `tail -f ~/meme-bot/data/logs/bot-$(date +%F).log` (Ctrl + C to leave) |
| Full self-check (3-5 min) | `cd ~/meme-bot && npm run check-ready` |
| Restart | `sudo systemctl restart meme-bot` |
| Stop / start | `sudo systemctl stop meme-bot` / `sudo systemctl start meme-bot` |
| Memory | `free -m` |

## What was done, step by step

### 0. Key and connection (laptop)
- Moved `Downloads\ssh-key-2026-11-27.key` to `C:\Users\ADMIN\.ssh\oracle-meme-bot.key`.
- Windows permissions: inheritance removed, only `ADMIN` may read it (`icacls <key> /inheritance:r`
  then `icacls <key> /grant:r ADMIN:(R)`), otherwise ssh refuses the key.
- `C:\Users\ADMIN\.ssh\config`:
  ```
  Host memebot
      HostName 145.241.188.214
      User ubuntu
      IdentityFile ~/.ssh/oracle-meme-bot.key
      IdentitiesOnly yes
      ServerAliveInterval 30
      ServerAliveCountMax 6
  ```

### 1. Updates, swap, clock (server)
```
sudo timedatectl set-timezone Africa/Harare
sudo apt-get update && sudo apt-get -y upgrade
sudo apt-get -y install unattended-upgrades iptables-persistent sqlite3 git
```
- Automatic security updates: `/etc/apt/apt.conf.d/20auto-upgrades` (daily list update +
  unattended-upgrade, weekly clean-up).
- Automatic reboot when an update needs it, at **05:15** (after the 04:30 daily bot restart,
  outside the Sunday 02:00 Lab): `/etc/apt/apt.conf.d/52meme-bot-reboot`. The bot starts again by itself.
- Swap: `/swapfile` 2 GB (in `/etc/fstab`), `vm.swappiness=10` (`/etc/sysctl.d/99-swap.conf`).
- Rebooted once to finish the updates.

### 2. Lock-down (server)
- SSH: `/etc/ssh/sshd_config.d/00-meme-bot-hardening.conf`: key login only
  (`PasswordAuthentication no`, `KbdInteractiveAuthentication no`), `PermitRootLogin no`,
  `MaxAuthTries 3`, `X11Forwarding no`.
- Firewall: Oracle's own iptables rules were kept (they allow only SSH port 22 in, everything
  else is rejected). IPv6: only SSH allowed (`ip6tables`, policy DROP). Saved with
  `sudo netfilter-persistent save`. (Don't use `ufw` on Oracle images; it can break their rules.)
- `rpcbind` (not needed) switched off.
- The bot listens on `127.0.0.1:3000` only (`HOST=127.0.0.1` in `private.env`). Nothing was
  opened on the Oracle website (Security List) either.

### 3. Node.js and the code
```
curl -fsSL https://deb.nodesource.com/setup_26.x -o /tmp/ns.sh && sudo -E bash /tmp/ns.sh
sudo apt-get install -y nodejs
```
Code copied from the laptop with scp (no GitHub needed). On the laptop, in the bot folder:
```
git archive --format=tar.gz -o code.tgz HEAD
scp code.tgz memebot:/tmp/code.tgz
ssh memebot "mkdir -p ~/meme-bot && tar -xzf /tmp/code.tgz -C ~/meme-bot"
```
The package contains only committed code: never `private.env`, `data/` or keys.
The bot needs no `npm install` (no outside packages).

### 4. Saved data
The laptop bot was stopped first (`stop-bot.bat`), then the whole `data` folder (trades,
paper state, Recorder database, Lab state, problem diary) was packed, copied and checked:
every file's checksum on the server matched the laptop, and the Recorder database passed
SQLite's integrity check.

### 5. private.env
Copied with `scp private.env memebot:meme-bot/private.env` (contents never shown), then
`chmod 600`. `BACKUP_REPO=BAT-lab-Survival/meme-bot-backups` was added on the server, because the
server copy has no git folder to find it from. The token may be called `BACKUP_GITHUB_TOKEN` or
`GITHUB_BACKUP_TOKEN`; both work.

### 6. systemd service
`/etc/systemd/system/meme-bot.service`:
```
[Unit]
Description=Meme coin paper-trading bot (keeper + server)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
User=ubuntu
WorkingDirectory=/home/ubuntu/meme-bot
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--max-old-space-size=400
ExecStart=/usr/bin/node keeper.js
Restart=always
RestartSec=5
KillMode=mixed
TimeoutStopSec=30
MemoryHigh=800M
MemoryMax=1500M
OOMScoreAdjust=200

[Install]
WantedBy=multi-user.target
```
Then `sudo systemctl daemon-reload && sudo systemctl enable --now meme-bot`.
System log size capped: `/etc/systemd/journald.conf.d/size.conf` with `SystemMaxUse=100M`.

How restarts work (always within 1 minute):
- The **keeper** (`keeper.js`) runs the bot and starts it again after any exit, crash or
  planned restart: 2-5 seconds at first, never more than 50 seconds. If the bot is frozen (no
  "I'm alive" for 3 minutes) it is killed and started again.
- If the keeper itself stops, systemd starts it again after 5 seconds, and never gives up
  (`StartLimitIntervalSec=0`). At boot it starts automatically.
- Tested on 27 Nov 2026: reboot, killing the bot, and killing the keeper all came back by themselves.

Memory: the bot uses about 100-150 MB; it restarts itself cleanly above 550 MB
(`settings.system.maxMemoryMb`). The Lab and backup run as separate processes with at most
512 MB each (a full-size Lab run adds about 50 MB). 1 GB + 2 GB swap is plenty.

### 7. Check and backup
`npm run check-ready` on the server, then one real backup ("Back up now" on the Paper page,
or `curl -s -X POST -H "x-owner: yes" ...` through the tunnel). The backup repository
`BAT-lab-Survival/meme-bot-backups` (private) was created on 27 Nov 2026. The server's token must
be allowed to use **only** that repository with **Contents: Read and write**
(github.com/settings/personal-access-tokens → the token → Edit). It should expire after you are back.

### 8. Laptop
Auto-start on the laptop was removed (`autostart-off.bat`), so two bots never run at once and
fight over the backups. Don't start the bot on the laptop while the server runs it.

## Updating the bot later

On the laptop, in the bot folder:
```
git archive --format=tar.gz -o code.tgz HEAD
scp code.tgz memebot:/tmp/code.tgz
ssh memebot "tar -xzf /tmp/code.tgz -C ~/meme-bot && sudo systemctl restart meme-bot"
```
`private.env` and `data/` on the server are kept (the package never contains them).

## Building a new server from scratch
Repeat steps 0-8 above with the new address. Copy `data/` from the old server (or restore
from the `meme-bot-backups` repository: `paper/` and `reports/` folders, and the `recorder`
branch for the Recorder export).
