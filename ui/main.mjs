// Bundle entry for dist/monitor.html.
import { createMonitorView } from './view.mjs';

/* global __APP_VERSION__ */
const version = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';
createMonitorView({ version }).start();
