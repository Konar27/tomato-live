import { config } from './config.js';
import { all } from './db.js';
import { createApp } from './app.js';
import { seed } from './auth.js';
import { startWorker } from './dispatch.js';
import { enqueueDispatch } from './orders.js';
import { closeAll } from './realtime.js';

seed();
// recover any ready order that lost its job
for (const o of all("SELECT id FROM orders WHERE status = 'READY' AND rider_id IS NULL")) enqueueDispatch(o.id);
const stopWorker = startWorker();
const server = createApp().listen(config.port, () => console.log(`Tomato Live on :${config.port}`));

process.on('SIGTERM', () => { stopWorker(); closeAll(); server.close(() => process.exit(0)); });
