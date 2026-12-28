/**
 * services/liveUpdates.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Tells every open page "tasks changed" the moment something is saved, so the
 * page can fetch its own data again. Server-Sent Events, no extra packages.
 *
 * Only the topic name is sent, never the data itself. Each page then uses the
 * normal API, so everyone still sees only what their role allows.
 *
 * Models opt in with:  watchModel(MySchema, 'tasks')
 */

const HEARTBEAT_MS = 25_000;   // below nginx's default 60s proxy_read_timeout
const BATCH_MS     = 150;      // several saves in one request → one message

const clients = new Set();
let pending = new Set();
let batchTimer = null;

function send(text) {
  for (const res of clients) res.write(text);
}

/** Announce that something under `topic` changed. */
function announce(topic) {
  if (clients.size === 0) return;
  pending.add(topic);
  if (batchTimer) return;
  batchTimer = setTimeout(() => {
    send(`data: ${JSON.stringify([...pending])}\n\n`);
    pending = new Set();
    batchTimer = null;
  }, BATCH_MS);
}

/** Announce after every write that goes through the model, wherever it comes from. */
function watchModel(schema, topic) {
  const notify = () => announce(topic);
  schema.post('save', notify);
  schema.post('insertMany', notify);
  schema.post(
    ['findOneAndUpdate', 'findOneAndDelete', 'findOneAndReplace', 'replaceOne',
      'updateOne', 'updateMany', 'deleteOne', 'deleteMany'],
    notify
  );
}

/** GET /api/live — keeps the connection open and streams the announcements. */
function liveHandler(req, res) {
  res.set({
    'Content-Type':      'text/event-stream',
    'Cache-Control':     'no-cache, no-transform',
    'X-Accel-Buffering': 'no',            // stops nginx holding messages back
  });
  res.flushHeaders();
  res.write(': connected\n\n');
  clients.add(res);

  const drop = () => clients.delete(res);
  res.on('close', drop);
  res.on('error', drop);
}

setInterval(() => send(': ping\n\n'), HEARTBEAT_MS).unref();

module.exports = { watchModel, announce, liveHandler };