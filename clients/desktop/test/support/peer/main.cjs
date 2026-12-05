// The remote party in the end-to-end tests: a second Electron process with a hidden window that
// runs a plain JsSIP phone (peer.ts) against the fake appliance. Fake microphone, and it does
// not check the test CA (the desktop app under test does).
const { app, BrowserWindow } = require("electron");

app.commandLine.appendSwitch("ignore-certificate-errors");
app.commandLine.appendSwitch("use-fake-device-for-media-stream");
app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
if (process.env.ZC_PEER_USER_DATA) app.setPath("userData", process.env.ZC_PEER_USER_DATA);

app.whenReady().then(() => {
  const w = new BrowserWindow({ show: false, width: 400, height: 300, webPreferences: { backgroundThrottling: false } });
  w.loadURL(process.env.ZC_PEER_URL);
});
