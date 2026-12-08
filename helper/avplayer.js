// Audio output for the macOS player service: AVPlayer driven through osascript (JXA).
//   osascript -l JavaScript avplayer.js
// Reads one JSON command per line on stdin and writes one JSON event per line on stdout.
// Commands: {cmd:"load", url, position?, play?}, {cmd:"play"}, {cmd:"pause"},
// {cmd:"seek", seconds}, {cmd:"volume", value}, {cmd:"nowPlaying", title, artist, duration}.
// Events: {type:"status", ...} four times a second while a track plays or loads, and after each
// command; {type:"ended"} when a track plays to the end,
// {type:"error", message}, {type:"remote", command, position?} when a media key or the system's
// Now Playing controls are used (command: play, pause, toggle, next, previous, seek).
// {type:"power", event} when the music was paused because the Mac goes to sleep or its lid was
// closed (event: sleep, lid).
// Exits when stdin closes, so it never outlives the service that started it.

ObjC.import('Foundation');
ObjC.import('AppKit');
ObjC.import('AVFoundation');
ObjC.import('CoreMedia');
ObjC.import('MediaPlayer');
ObjC.import('stdlib');

// AVPlayer and AVPlayerItem aren't in AVFoundation's BridgeSupport, so `$.AVPlayer` is
// undefined; the classes are loaded, though, and NSClassFromString reaches them. Their enum
// constants are missing for the same reason and are spelled out below.
const AVPlayer = $.NSClassFromString('AVPlayer');
const AVPlayerItem = $.NSClassFromString('AVPlayerItem');
const ITEM_FAILED = 2; // AVPlayerItemStatusFailed
const WAITING = 1; // AVPlayerTimeControlStatusWaitingToPlayAtSpecifiedRate
const PLAYING = 2; // AVPlayerTimeControlStatusPlaying

const stdout = $.NSFileHandle.fileHandleWithStandardOutput;
const stdin = $.NSFileHandle.fileHandleWithStandardInput;
const center = $.NSNotificationCenter.defaultCenter;
const player = AVPlayer.alloc.init;
let pending = '';
let item = null;

const NOW_PLAYING_PLAYING = 1; // MPNowPlayingPlaybackStatePlaying
const NOW_PLAYING_PAUSED = 2; // MPNowPlayingPlaybackStatePaused
const SUCCESS = 0; // MPRemoteCommandHandlerStatusSuccess
const ACTIVATION_ACCESSORY = 1; // NSApplicationActivationPolicyAccessory
const commandCenter = $.MPRemoteCommandCenter.sharedCommandCenter;
const infoCenter = $.MPNowPlayingInfoCenter.defaultCenter;
/**
 * Track shown in Now Playing: {title, artist, duration}. There is no cover: MPMediaItemArtwork
 * takes a block that must return an NSImage, and a JXA function hands back a JSValue instead,
 * which crashes the process when the system asks for the image.
 */
let nowPlaying = null;
/** What Now Playing was last told, so it's only updated when playback actually changes. */
let published = { playing: false, duration: 0 };
/**
 * The status timer runs only while there is something to report: it stops once a track is
 * paused with its length known for two ticks in a row, and each command starts it again.
 */
let ticker = null;
let idleTicks = 0;

function startTicking() {
  idleTicks = 0;
  if (!ticker) {
    ticker = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(0.25, controller, 'onTick:', $(), true);
  }
}

function send(event) {
  stdout.writeData($(JSON.stringify(event) + '\n').dataUsingEncoding($.NSUTF8StringEncoding));
}

function seconds(time) {
  return time && time.timescale > 0 ? time.value / time.timescale : 0;
}

function status() {
  const current = player.currentItem;
  // Numeric properties come back wrapped, hence Number() before comparing.
  const failed = current && Number(current.status) === ITEM_FAILED;
  const control = Number(player.timeControlStatus);
  return {
    type: 'status',
    position: seconds(player.currentTime),
    duration: current ? seconds(current.duration) : 0,
    playing: control === PLAYING,
    buffering: control === WAITING,
    error: failed ? ObjC.unwrap(current.error.localizedDescription) : undefined,
  };
}

/**
 * Publishes the current track to the system's Now Playing (Control Center, media keys). The
 * system extrapolates the elapsed time from the rate, so this only needs to run when playback
 * starts, stops, seeks or the track changes.
 */
function publishNowPlaying() {
  if (!nowPlaying) {
    return;
  }
  const s = status();
  const duration = s.duration || nowPlaying.duration || 0;
  const info = $.NSMutableDictionary.dictionary;
  info.setObjectForKey($(nowPlaying.title), $('title'));
  info.setObjectForKey($(nowPlaying.artist), $('artist'));
  info.setObjectForKey($.NSNumber.numberWithDouble(duration), $('playbackDuration'));
  info.setObjectForKey($.NSNumber.numberWithDouble(s.position), $('MPNowPlayingInfoPropertyElapsedPlaybackTime'));
  info.setObjectForKey($.NSNumber.numberWithDouble(s.playing ? 1 : 0), $('MPNowPlayingInfoPropertyPlaybackRate'));
  infoCenter.nowPlayingInfo = info;
  infoCenter.playbackState = s.playing ? NOW_PLAYING_PLAYING : NOW_PLAYING_PAUSED;
  published = { playing: s.playing, duration };
}

function handle(command) {
  switch (command.cmd) {
    case 'load': {
      if (item) {
        center.removeObserverNameObject(controller, $.AVPlayerItemDidPlayToEndTimeNotification, item);
      }
      item = AVPlayerItem.playerItemWithURL($.NSURL.URLWithString(command.url));
      center.addObserverSelectorNameObject(controller, 'onEnd:', $.AVPlayerItemDidPlayToEndTimeNotification, item);
      player.replaceCurrentItemWithPlayerItem(item);
      if (command.position) {
        player.seekToTime($.CMTimeMakeWithSeconds(command.position, 600));
      }
      if (command.play !== false) {
        player.play;
      }
      break;
    }
    case 'play':
      player.play;
      break;
    case 'pause':
      player.pause;
      break;
    case 'seek':
      player.seekToTime($.CMTimeMakeWithSeconds(command.seconds, 600));
      break;
    case 'volume':
      player.volume = command.value;
      break;
    case 'nowPlaying':
      nowPlaying = { title: command.title, artist: command.artist, duration: command.duration };
      break;
  }
  send(status());
  publishNowPlaying();
  startTicking();
}

/**
 * Whether the lid is closed and that puts the Mac to sleep, as the power manager tells `ioreg`:
 * with an external display (clamshell mode) a closed lid doesn't, and the music goes on.
 */
function lidClosed() {
  try {
    const task = $.NSTask.alloc.init;
    task.launchPath = '/usr/sbin/ioreg';
    task.arguments = $(['-r', '-k', 'AppleClamshellState', '-d', '1']);
    const pipe = $.NSPipe.pipe;
    task.standardOutput = pipe;
    task.launch;
    const data = pipe.fileHandleForReading.readDataToEndOfFile;
    task.waitUntilExit;
    const out = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)) || '';
    return /"AppleClamshellState" = Yes/.test(out) && !/"AppleClamshellCausesSleep" = No/.test(out);
  } catch (e) {
    return false;
  }
}

/**
 * Pauses the music for the system: before the Mac sleeps, so it doesn't wake up playing, and when
 * the lid is closed, since the Mac may stay awake for a while after that (or for good, when
 * something holds it awake) with the music still playing. The service learns it from the status.
 */
function pauseFor(reason) {
  if (Number(player.timeControlStatus) === 0 && Number(player.rate) === 0) {
    return;
  }
  player.pause;
  const s = status();
  s.playing = false;
  s.buffering = false;
  send(s);
  send({ type: 'power', event: reason });
  publishNowPlaying();
  startTicking();
}

/** A target for a media key or Now Playing control: reports it to the service. */
function remote(name, event) {
  const message = { type: 'remote', command: name };
  if (name === 'seek') {
    message.position = Number(event.positionTime);
  }
  send(message);
  return SUCCESS;
}

ObjC.registerSubclass({
  name: 'YMAudioController',
  superclass: 'NSObject',
  methods: {
    'onInput:': {
      types: ['void', ['id']],
      implementation: function (note) {
        const data = note.userInfo.objectForKey($.NSFileHandleNotificationDataItem);
        if (Number(data.length) === 0) {
          $.exit(0);
        }
        pending += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
        let end;
        while ((end = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, end);
          pending = pending.slice(end + 1);
          try {
            handle(JSON.parse(line));
          } catch (e) {
            send({ type: 'error', message: String(e) });
          }
        }
        stdin.readInBackgroundAndNotify;
      },
    },
    'onTick:': {
      types: ['void', ['id']],
      implementation: function () {
        if (!player.currentItem) {
          return;
        }
        const s = status();
        send(s);
        if (nowPlaying && (s.playing !== published.playing || Math.abs(s.duration - published.duration) > 0.5)) {
          publishNowPlaying();
        }
        const idle = !s.playing && !s.buffering && (s.duration > 0 || !!s.error);
        idleTicks = idle ? idleTicks + 1 : 0;
        if (idleTicks >= 2) {
          ticker.invalidate;
          ticker = null;
        }
      },
    },
    'onPlay:': { types: ['long', ['id']], implementation: (event) => remote('play', event) },
    'onPause:': { types: ['long', ['id']], implementation: (event) => remote('pause', event) },
    'onToggle:': { types: ['long', ['id']], implementation: (event) => remote('toggle', event) },
    'onNext:': { types: ['long', ['id']], implementation: (event) => remote('next', event) },
    'onPrevious:': { types: ['long', ['id']], implementation: (event) => remote('previous', event) },
    'onSeek:': { types: ['long', ['id']], implementation: (event) => remote('seek', event) },
    'onWillSleep:': {
      types: ['void', ['id']],
      implementation: function () {
        pauseFor('sleep');
      },
    },
    'onScreensSlept:': {
      types: ['void', ['id']],
      implementation: function () {
        if (lidClosed()) {
          pauseFor('lid');
        } else {
          // The power manager may report the lid a moment after the display goes dark.
          $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(1.5, controller, 'onLidCheck:', $(), false);
        }
      },
    },
    'onLidCheck:': {
      types: ['void', ['id']],
      implementation: function () {
        if (lidClosed()) {
          pauseFor('lid');
        }
      },
    },
    'onEnd:': {
      types: ['void', ['id']],
      implementation: function () {
        send({ type: 'ended' });
      },
    },
  },
});

const controller = $.YMAudioController.alloc.init;

function run() {
  // A launched background app (no Dock icon), so the system routes media keys here.
  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy(ACTIVATION_ACCESSORY);
  app.finishLaunching;
  const targets = {
    playCommand: 'onPlay:',
    pauseCommand: 'onPause:',
    togglePlayPauseCommand: 'onToggle:',
    nextTrackCommand: 'onNext:',
    previousTrackCommand: 'onPrevious:',
    changePlaybackPositionCommand: 'onSeek:',
  };
  for (const name in targets) {
    const command = commandCenter[name];
    command.enabled = true;
    command.addTargetAction(controller, targets[name]);
  }
  center.addObserverSelectorNameObject(controller, 'onInput:', $.NSFileHandleReadCompletionNotification, stdin);
  // Sleep and the displays going dark are posted to the workspace's own center. The names are the
  // constants' values, spelled out in case the bridge lacks the constants.
  const workspace = $.NSWorkspace.sharedWorkspace.notificationCenter;
  workspace.addObserverSelectorNameObject(controller, 'onWillSleep:', $('NSWorkspaceWillSleepNotification'), $());
  workspace.addObserverSelectorNameObject(controller, 'onScreensSlept:', $('NSWorkspaceScreensDidSleepNotification'), $());
  stdin.readInBackgroundAndNotify;
  send({ type: 'ready' });
  $.NSRunLoop.currentRunLoop.run;
}
