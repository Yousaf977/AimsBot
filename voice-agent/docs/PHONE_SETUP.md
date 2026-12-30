# Phone calls (Phase 3): setup guide

This guide makes the HR agent call a real phone number.
Read every step. Do them in order. Each step says **what** it does and **why**.

## The big picture

```
place_call.py  ->  Asterisk (in Ubuntu/WSL on this PC)  ->  Android phone (Wi-Fi)  ->  SIM call  ->  candidate
                                     |
                       candidate answers
                                     |
                    AudioSocket (TCP port 9092)  ->  phone\audiosocket_server.py  ->  our agent (same as web call)
```

- **Asterisk** is free phone-exchange software (a "PBX"). It runs inside Ubuntu, and Ubuntu runs inside Windows (WSL).
- **The Android phone** is the "gateway". An app on it takes calls from Asterisk and dials them with its SIM.
- **AudioSocket** is a simple way for Asterisk to send the call audio to our Python program.
- **Our agent** is the same one you tested in the browser. Only the "pipe" for the audio is different.

What you need:

- This PC (LAN IP **192.168.0.209**, on cable). About **6 GB free on C:** for Ubuntu and Asterisk.
- An **Android 13 or newer** phone with a SIM, on the **same office Wi-Fi**.
- About 1-2 hours for the first setup.

Files in this project used here:

| File | What it is |
|---|---|
| `phone\audiosocket_server.py` | Our server. Asterisk connects every answered call to it. |
| `phone\place_call.py` | Starts one test call (only to numbers you allowed). |
| `phone\fake_asterisk.py` | Test tool. Pretends to be Asterisk, so you can test without a phone. |
| `phone\asterisk\pjsip.conf` | Asterisk: the Android phone account (username/password). |
| `phone\asterisk\extensions.conf` | Asterisk: what happens in a call (ring the phone, then connect the agent). |
| `phone\asterisk\modules.conf`, `rtp.conf` | Asterisk: which parts to load, which audio ports to use. |
| `phone\asterisk\outgoing.call.example` | Example "call file" (place_call.py makes these for you). |
| `config.yaml` -> `phone:` | Port, allowed test numbers, and other phone settings. |

---

## A. Install Ubuntu (WSL2) on Windows

**What:** WSL lets Windows run Linux. Asterisk works best on Linux.
**Why:** There is no good free Asterisk for Windows.

1. Click Start, type `PowerShell`, right-click it, choose **Run as administrator**.
2. Run:
   ```powershell
   wsl --install -d Ubuntu
   ```
3. **Restart the PC** when it asks.
4. After the restart, an Ubuntu window opens. Choose a Linux **username** and **password**. Write the password down. (`sudo` asks for it.)

> **C: space:** Ubuntu + Asterisk use about 4-6 GB on C:. C: is almost full. Free space first.
> If the PC has another *local* disk (not S:, a network drive cannot hold WSL), you can move Ubuntu there later:
> `wsl --shutdown` then `wsl --manage Ubuntu --move D:\WSL\Ubuntu`.

### A2. Turn on "mirrored" networking (recommended)

**What:** Normally WSL is hidden behind its own private network. "Mirrored" mode makes Ubuntu use the PC's real network.
**Why:** Then the Android phone can reach Asterisk at `192.168.0.209:5060`, and Asterisk can reach our server at `127.0.0.1:9092`. No port forwarding is needed.

1. Open Notepad. Paste this:
   ```ini
   [wsl2]
   networkingMode=mirrored

   [experimental]
   hostAddressLoopback=true
   ```
2. Save it as `C:\Users\Operations\.wslconfig` (choose "All files" so Notepad does not add `.txt`).
3. In PowerShell run `wsl --shutdown`, then open Ubuntu again.
4. Check: in Ubuntu run `ip addr | grep 192.168`. You should see `192.168.0.209`. Then mirrored mode works.

> **If you do not use mirrored mode:** Ubuntu gets its own address. Find the Windows address from Ubuntu with
> `ip route | grep default` (the IP after `via`, e.g. `172.28.80.1`). Put that IP in `AGENT_HOST` in
> `extensions.conf`. You would also need port forwarding for the phone. Mirrored mode is much easier.

### A3. Open the firewall (admin PowerShell)

**What:** Lets the phone on Wi-Fi reach Asterisk. **Why:** Windows blocks new incoming connections.
SIP (call setup) uses UDP 5060. Call audio (RTP) uses UDP 10000-20000. Only the office LAN is allowed.

```powershell
New-NetFirewallRule -DisplayName "Asterisk SIP (LAN)" -Direction Inbound -Protocol UDP -LocalPort 5060 -RemoteAddress 192.168.0.0/24 -Action Allow
New-NetFirewallRule -DisplayName "Asterisk RTP (LAN)" -Direction Inbound -Protocol UDP -LocalPort 10000-20000 -RemoteAddress 192.168.0.0/24 -Action Allow
# Mirrored WSL also has its own "Hyper-V firewall". Open the same ports there:
New-NetFirewallHyperVRule -Name "WSL-SIP" -DisplayName "WSL SIP 5060" -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol UDP -LocalPorts 5060
New-NetFirewallHyperVRule -Name "WSL-RTP" -DisplayName "WSL RTP" -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol UDP -LocalPorts 10000-20000
```

Also check the office network is "Private" in Windows (Settings -> Network -> Ethernet -> Private network).

---

## B. Install and set up Asterisk (in Ubuntu)

**What:** Installs Asterisk and gives it our settings. **Why:** Asterisk rings the phone and sends the audio to our agent.

1. Install:
   ```bash
   sudo apt update
   sudo apt install -y asterisk
   ```
2. **Check AudioSocket is included** (we need it):
   ```bash
   ls /usr/lib/x86_64-linux-gnu/asterisk/modules/ | grep -i audiosocket
   ```
   You want to see `app_audiosocket.so` and `res_audiosocket.so` (and usually `chan_audiosocket.so`).
   - **Seen?** Good, go to step 3.
   - **Nothing?** Ubuntu's package does not have it. Build Asterisk yourself (about 30 minutes):
     ```bash
     sudo apt remove -y asterisk
     cd /usr/src && sudo wget https://downloads.asterisk.org/pub/telephony/asterisk/asterisk-22-current.tar.gz
     sudo tar xzf asterisk-22-current.tar.gz && cd asterisk-22.*/
     sudo contrib/scripts/install_prereq install
     sudo ./configure --with-jansson-bundled
     sudo make menuselect   # check "app_audiosocket" under Applications is selected (it is by default)
     sudo make -j4 && sudo make install && sudo make samples && sudo make config
     ```
     Built from source, the modules folder is `/usr/lib/asterisk/modules/`.
3. **See our files from Ubuntu.** Ubuntu does not see the S: network drive by itself. Connect it:
   ```bash
   sudo mkdir -p /mnt/s
   sudo mount -t drvfs 'S:' /mnt/s
   ls /mnt/s/Yousaf/aimsbot-voice-agent/hr-voice-agent/phone/asterisk
   ```
   If `S:` does not work, use the network path: `sudo mount -t drvfs '\\data\Social Media' /mnt/s`.
4. **Copy our Asterisk files** (the first line keeps a backup of the original files):
   ```bash
   sudo cp -r /etc/asterisk /etc/asterisk.orig
   cd /mnt/s/Yousaf/aimsbot-voice-agent/hr-voice-agent/phone/asterisk
   sudo cp pjsip.conf extensions.conf modules.conf rtp.conf /etc/asterisk/
   ```
5. **Set the phone's password.** Pick a long random password (example: `openssl rand -hex 12` makes one).
   ```bash
   sudo nano /etc/asterisk/pjsip.conf      # replace CHANGE_ME_PASSWORD, then Ctrl+O, Enter, Ctrl+X
   ```
6. **Restart Asterisk and check it:**
   ```bash
   sudo systemctl restart asterisk
   sudo systemctl status asterisk --no-pager        # should say "active (running)"
   sudo asterisk -rx "module show like audiosocket"  # should list app_audiosocket
   sudo asterisk -rx "pjsip show endpoints"          # should list android-gateway
   sudo asterisk -rx "dialplan show ai-outbound"     # should show our call steps
   ```
   If Asterisk does not start, read the reason: `sudo journalctl -u asterisk -n 50`.
   A line like "required module ... not found" means that module is missing (see step 2).

> **Keep Ubuntu running.** WSL stops when no Ubuntu window is open for a while. During tests, keep one Ubuntu window open.
> To watch calls live: `sudo asterisk -rvvv` (type `exit` to leave; Asterisk keeps running).

**Optional: Opus codec.** Opus sounds better than G.711, but Ubuntu's Asterisk usually has no `codec_opus`.
Check with `sudo asterisk -rx "core show codecs" | grep -i opus`. If it is there, in `pjsip.conf` use the line
`allow = opus,ulaw,alaw`. G.711 (ulaw/alaw) is fine for phone calls: the mobile network is narrow-band anyway.

---

## C. Set up the Android phone (the SIM gateway)

**What:** The free app [sparkcyf/android-voice-sip-agent](https://github.com/sparkcyf/android-voice-sip-agent) (GPL-2.0)
makes the phone a "SIP trunk": Asterisk sends it a call, and the phone dials that number with its SIM.
**Why:** It is the cheapest way to make real mobile calls for a test. (No root needed. It uses **Shizuku**.)

1. **Install Shizuku** (from Google Play or its GitHub page). Shizuku gives the app extra rights without root.
   - On the phone: Settings -> About phone -> tap "Build number" 7 times (turns on Developer options).
   - Settings -> Developer options -> turn on **Wireless debugging**.
   - Open Shizuku -> "Start via Wireless debugging" -> follow the pairing steps.
   - After **every phone restart** you must start Shizuku again.
   - On some MediaTek/Transsion phones Shizuku 13.6.0 fails. Use 13.5.4 there.
2. **Install the app**: download the APK from the app's GitHub **Releases** page and install it.
3. Open the app: turn on takeover, go to **Health**, tap **Grant Shizuku**, allow it.
4. Open **Settings** in the app and fill in:

   | Setting | Value |
   |---|---|
   | PBX host | `192.168.0.209` |
   | Port | `5060` |
   | Transport | `udp` |
   | SIP domain | `192.168.0.209` (or leave empty) |
   | User | `android-gateway` |
   | Password | the password you put in `pjsip.conf` |
   | SRTP | `off` |
   | Allowed dial-out prefixes | your test number(s) only (extra safety) |

   Tap **Save & apply**. Turn on **Take over calls**.
5. **Keep the phone awake and online:**
   - Keep it **on the charger**, screen on if possible.
   - Settings -> Apps -> (the app) and Shizuku -> Battery -> **Unrestricted** (battery optimisation off).
   - Wi-Fi: "keep Wi-Fi on during sleep" = always.
6. **Check it is connected.** In Ubuntu:
   ```bash
   sudo asterisk -rx "pjsip show contacts"
   ```
   You want a line with `android-gateway` and **Avail**. If it is empty, see Troubleshooting.

> **Two-way audio does not work on every phone.** This is a known limit of the app (its README says so).
> People report it worked with **Direct telephony** on and **local mute off**. Test this first, with your own number.
> The app carries **one call at a time**.

---

## D. Start our agent server

**What:** Starts the program that talks to the candidate. **Why:** Asterisk connects every answered call to it.

In a Windows terminal (cmd or PowerShell):

```bat
cd /d S:\Yousaf\aimsbot-voice-agent\hr-voice-agent
C:\Users\Operations\aimsbot-voice-envs\agent\Scripts\python.exe phone\audiosocket_server.py
```

Wait for: `AudioSocket server listening on ('0.0.0.0', 9092)`. (The first start takes 10-60 s: it loads the AI libraries once.)
Keep this window open. Logs also go to `logs\phone_server.log`.
If Windows Firewall asks about Python: with mirrored WSL you can say **Cancel**; Asterisk uses 127.0.0.1.

**Test 1, no phone at all (optional):** in a second window:
```bat
C:\Users\Operations\aimsbot-voice-envs\agent\Scripts\python.exe phone\fake_asterisk.py
```
It plays a recorded caller line and saves the agent's answer to `S:\Yousaf\aimsbot-voice-agent\work\fake_asterisk_out.wav`.

**Test 2, Asterisk -> agent, still no phone call:** in Ubuntu:
```bash
sudo asterisk -rx "channel originate Local/agent-test@ai-outbound application Wait 20"
```
The server window should show `Call 00000000-...` and the agent's greeting. This proves Asterisk can reach the server.

---

## E. The first real test calls

**What:** The agent calls a number. **Why:** To test the full path with a real SIM.

1. Open `config.yaml`. In the `phone:` part, replace the placeholder with **your own mobile number**:
   ```yaml
   allowed_numbers: ["03001234567"]
   ```
   `place_call.py` refuses every number that is not in this list.
2. Server running (step D)? Phone shows **Avail** (step C6)? Then run:
   ```bat
   C:\Users\Operations\aimsbot-voice-envs\agent\Scripts\python.exe phone\place_call.py 03001234567
   ```
   To make the agent talk about a CRM lead: add `--candidate 12` (the lead's id).
   To only see the call file, without calling: add `--dry-run`.
3. Your mobile rings (Asterisk waits up to 75 s). Answer. The agent greets you after a few seconds.
4. Talk normally. Ask about the interview, salary, timing. Then hang up.
5. When your own number works well, add the **office number** to `allowed_numbers` and test again.

Watch the call in Ubuntu with `sudo asterisk -rvvv`. You will see `Dial result: ANSWER` etc.

---

## F. Test checklist

Fill this in for each test call.

| # | Check | How to check | OK? |
|---|---|---|---|
| 1 | Phone is registered | `sudo asterisk -rx "pjsip show contacts"` shows `android-gateway ... Avail` | |
| 2 | Call rings within 60 s | Time from `place_call.py` to your phone ringing | |
| 3 | You hear the agent | Greeting is clear after you answer | |
| 4 | The agent hears you | Server window shows what you said (transcript line) and it answers to it | |
| 5 | Voice quality | No robot sound, no cuts, normal volume | |
| 6 | Latency | Seconds from when **you stop** speaking to when the **agent starts**. Goal: under 2-3 s | |
| 7 | Interruption | Talk while the agent talks. It should stop and listen | |
| 8 | You hang up | Hang up your phone. Server says `call ended by the far side` | |
| 9 | Agent hangs up | Say goodbye / let it end. Your phone call ends by itself | |
| 10 | Transcript saved | New file in `logs\transcripts\` (name has date and candidate name) | |

---

## G. Troubleshooting

| Problem | Likely reason | What to do |
|---|---|---|
| `pjsip show contacts` is empty | Phone cannot reach Asterisk | Same Wi-Fi? Mirrored mode on (step A2)? Firewall rules (A3)? Password same in app and `pjsip.conf`? Watch `sudo asterisk -rvvv` while you tap "Save & apply" in the app. |
| "Wrong password" / 401 in the Asterisk log | Password mismatch | Fix it in the app or `pjsip.conf`, then `sudo asterisk -rx "pjsip reload"`. |
| Phone never rings, `Dial result: CHANUNAVAIL` | Phone not registered | See the first row. Is Shizuku running? Is "Take over calls" on? |
| `NOANSWER` | Nobody answered in 75 s | Normal. Try again. |
| Call connects but **one-way audio** (only one side hears) | Device limit of the Android app, or RTP blocked | First try the app's Direct telephony / local mute off. Check the RTP firewall rules (UDP 10000-20000). Some phones simply cannot do it: try another phone. |
| Call connects, **no agent at all** | Asterisk cannot reach the server | Is `audiosocket_server.py` running? Mirrored mode: `AGENT_HOST` must be `127.0.0.1`. NAT mode: use the IP from `ip route | grep default`, and allow port 9092 in Windows Firewall. Asterisk log shows "Unable to connect to AudioSocket server". |
| Long silence after answering | The agent is starting up (it is set up fresh for each call) | Measured locally: about 5-11 s. Keep the server running (the first call after a start is the slowest). |
| Robot / chopped voice | Weak Wi-Fi, or codec problem | Move the phone near the router. Keep `allow = ulaw,alaw`. Check `sudo asterisk -rx "core show channels"` during a call. |
| Codec mismatch, "488 Not Acceptable" | Phone and Asterisk have no codec in common | Use `allow = ulaw,alaw` (the app supports G.711). Do not set only `opus` if `codec_opus` is not installed. |
| `place_call.py` says "not in phone.allowed_numbers" | Safety lock | Add the number to `config.yaml` (only test numbers!). |
| `place_call.py` says "Could not hand the call to Asterisk in WSL" | Wrong distro name, or Asterisk not installed | `wsl -l -v` shows the name; set `phone.wsl_distro`. Check `/var/spool/asterisk/outgoing` exists. |
| Asterisk will not start after copying our files | A required module is missing | `sudo journalctl -u asterisk -n 50`. See step B2. |

---

## H. Legal and risk note (please read)

- **PTA rules (Pakistan).** Using a normal SIM as a "GSM gateway" to route calls, and making automated calls, can break
  PTA and mobile-operator rules. Operators look for SIMs that make many calls from one device. Such SIMs are often
  **blocked**, and the owner can get into trouble. Check the current PTA rules and your operator's terms before using this beyond tests.
- **Keep it small.** Only a **few test calls**, to your own number and the office number. No bulk calling.
- **Get consent.** Only call people who agreed to be called. The agent says it is an AI assistant; keep it that way.
- **Personal data.** Transcripts contain candidate data. They stay in `logs\` (not in git).
- **For real use (production), use a proper SIP trunk** from a licensed provider (they give a business number and legal
  call routing). Our agent and Asterisk setup stay the same: you only change the trunk in `pjsip.conf` and `extensions.conf`.
