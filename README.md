# Display Networks [![MIT license](http://img.shields.io/badge/license-MIT-lightgrey.svg)](http://opensource.org/licenses/MIT)

[URL-Based Digital Signage Platform](https://displaynet.works)

## ⚙️ How It Works

1. **Install the Display Networks server**  
   Create an `A` record pointing `yourdomain.com` to your server IP.
   Log in as root into your self-hosted Debian VPS using ssh:
   - Run `setup-server.sh` script to set up server.
   - This configures:
     - Nginx with HTTPS via Let's Encrypt
     - A local lowdb JSONL database
     - The Express API backend
     - PM2 process manager
     - Admin user
     - Unattended updates
     - Fail2ban

2. **Create your content**  
   Build your signage content as either a web page or a list of videos. Publish to the web.

3. **Set up your channel**  
   Log into Display Networks, create a new channel, give it a name, and either:
   - Enter the URL to your hosted content, **or**
   - Paste a list of MP4 video URLs

   The player skips videos that fail or stall and periodically retries them,
   including after connectivity returns. Videos are not explicitly cached for
   offline playback; availability depends on the browser and the video host's
   caching settings.

   The administrator can create channels and rules directly without a second
   account. The menu also provides **Users** for inviting members to the
   administrator's group and **Group Admins** for inviting administrators of
   separate groups. Each group shares its own channels and rules.

4. **Deploy your screen(s)**  
   Use the provided `setup-display.sh` to set up displays running Debian, LightDM + Chromium in kiosk mode.  
   Point it to your channel URL. The script downloads its recovery files from
   the GitHub release, so it is the only file you need to copy to a new display.

5. **You're live**  
   Once setup is complete, your screen(s) will display the channel content immediately.

6. **Update anytime, remotely**  
   Log back into Display Networks, edit the channel and change the content URL or video list.  
   All screens on that channel will update automatically—no reconfiguration needed.

---

## 🛠️ Tech Stack

This project uses:
* **Database:** [lowdb](https://github.com/typicode/lowdb), stored as a local JSONL file
* **Backend:** [Node.js](https://nodejs.org) + [Express.js](http://expressjs.com)
* **Frontend:** [Angular 2+](https://angular.io) with [Angular CLI](https://cli.angular.io)
* **UI & Styling:** [Bootstrap 5](http://www.getbootstrap.com) & [Font Awesome](http://fontawesome.io)
* **Auth & Security:** [JSON Web Token](https://jwt.io) & [Bcrypt.js](https://github.com/dcodeIO/bcrypt.js)

---

## 🚀 Local Development Setup

### Prerequisites

Ensure you have the following installed locally:
* [nvm](https://github.com/nvm-sh/nvm) (Node Version Manager) to install and
  switch Node.js versions. After cloning, run this from the project root to
  install and use the version in `.nvmrc`:
  ```bash
  nvm install
  nvm use
  ```
* [Angular CLI](https://cli.angular.io):
  ```bash
  npm i -g @angular/cli
  ```

### Installation

1. Clone the repository and navigate to the project root:
   ```bash
   git clone [https://github.com/webitupdotbiz/displaynetworks.git](https://github.com/webitupdotbiz/displaynetworks.git)
   cd displaynetworks
   ```

2. Install all dependencies:
   ```bash
   npm install
   ```

### Running Locally

Copy `.env.example` to `.env-dev` and set `TOKEN_SECRET`,
`REFRESH_TOKEN_SECRET`, `APP_ADMIN_LOGIN_EMAIL`, and
`APP_ADMIN_LOGIN_PASSWORD`. The first startup creates the administrator only
when the database file does not exist. Keep these values private.

lowdb 8 requires Node.js 26 or newer. `LOWDB_PATH` defaults to
`data/displaynetworks.jsonl`. The file contains password
hashes and other sensitive user information. Keep it private and use only one
server process per file.

The server installer creates the first administrator using the prompted email
and password. Setup values cannot contain double quotes, newlines, or literal
`\n` or `\r` sequences. Run `bash /usr/local/bin/dnbackup` to upload a lowdb
snapshot and configuration, and `bash /usr/local/bin/dnrestore` to restore a
new-format snapshot while retaining the previous database file.
Backups contain sensitive data and must be kept private.  The installer's `restore` and `recover` modes restore before
starting the server; `recover` also restores configuration from the backup.

If server setup fails, correct the reported problem and rerun the same command,
including the original `restore` or `recover` argument if used. Setup resumes
using the saved configuration and selected backup, and refuses to replace an
unrecognized database or installation. A completed installation cannot be
rerun as a new installation. When APT reports a corrupt cached package index,
setup removes the reported index and retries the update.

Setup state and the error log are kept in `/var/lib/displaynetworks-setup`.
APT output and retry details are written to the error log.
This directory contains credentials and may contain a backup; keep it private
and do not remove it while resuming. 

```bash
npm run dev
```

This runs `concurrently` to execute:
* Angular CLI dev server with proxy settings (`ng serve --proxy-config proxy.conf.json --open`)
* TypeScript watch compilation for Express (`tsc -w -p server`)
* Nodemon backend supervisor (`nodemon dist/server/app.js`)

Your default browser will automatically open to `http://localhost:4200`. Changes to client or server code will trigger live reloading and server restarts automatically.

---

## 🧪 Testing & Code Quality

Run tests across the client and server components:

```bash
# Run client unit tests
npm run test

# Run server unit tests
npm run test:server

# Run combined test coverage reports
npm run test:coverage

# Run linting checks
npm run lint

# Install Playwright dependencies and execute end-to-end tests
npm run e2e:install
npm run e2e
```

The Playwright suite starts its own Angular and API servers on ports 4310 and
4311 with a temporary database and randomly generated test credentials. It does
not use the development database. Stop any processes using those ports before
running it. Use the Node version from `.nvmrc`; run a single browser with
`npm run e2e -- --project=chromium`.

---

## 📦 Production Build

To test or build for production locally:

```bash
# Build both Angular client and Express TypeScript server
npm run build

# Run production server
npm run start
```

### Run with Docker

A single container serves the Angular client, the API, and the WebSocket server on one port (no nginx required). Data is stored in the `dn-data` volume.

```bash
cp .env.example .env   # set TOKEN_SECRET, REFRESH_TOKEN_SECRET and the admin login
docker compose up -d --build
```

Open `http://localhost:3000` (change the host port with `PORT` in `.env`). Put your own TLS-terminating proxy in front if you expose it publicly. Run a single instance only, because the database is a local file.

---

## 📄 License & Credits

Display Networks is based on [Angular-Full-Stack](https://github.com/DavideViolante/Angular-Full-Stack) by Davide Violante.  
Ongoing development by [Web It Up!](https://webitup.biz)

Display Networks comes with ABSOLUTELY NO WARRANTY, to the extent permitted by applicable law.
