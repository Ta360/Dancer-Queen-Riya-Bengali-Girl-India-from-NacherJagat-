# Dancer Queen Riya Bengali Girl from Nacherjagat Indian Lady

A private dance video dashboard that runs on your own Windows PC.

- One folder, `Riya Dancing Videos`, with a **Browse videos** button, drag and drop, and upload progress
- Syncs with the folder on disk and skips duplicate files
- Dotted chart, pie chart and bar chart of plays by time, date and month, plus a play history
- Shows which song is playing now
- Google login, limited to one owner account
- Day mode and night mode

## Start it

1. Install [Python 3.11 or newer](https://www.python.org/downloads/). Nothing else needs installing.
2. Download this repository (**Code > Download ZIP**) and unzip it.
3. Double-click `start.bat` and keep its window open.
4. Open http://localhost:8765

Without `start.bat`, run `python server.py`. Options: `--port 8765` and `--home FOLDER` (where videos and data are kept).

## Set up Google login

1. In [Google Cloud: OAuth clients](https://console.cloud.google.com/auth/clients), create a client of type **Web application**.
2. Under **Authorized JavaScript origins**, add `http://localhost:8765` and `http://localhost`. No redirect URI is needed.
3. If the app is in **Testing**, add your Gmail address under **Audience > Test users**.
4. Paste the client ID on the dashboard's login page. The client secret is not used.

The first Google account to sign in becomes the owner. After that, only it can log in.

## Good to know

- The server only answers on your own PC. It is not built to be put on the public internet.
- It cannot run on GitHub Pages, because uploads, login and play tracking need the Python server.
- Videos and the `data` folder (login and history) are never committed: see `.gitignore`.
- MP4 (H.264) plays best. Browsers often cannot play AVI, WMV and some MKV files.

## Files

| File | What it does |
|---|---|
| `server.py` | Login, uploads, folder sync, video streaming, play history |
| `static/` | The dashboard page, styles and charts |
| `start.bat` | Finds Python, starts the server and opens the browser |
