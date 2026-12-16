#!/usr/bin/env node
// Local administration of the agent event data. See docs/AGENT-EVENTS.md.
// Never exposed through MCP; nothing here is reachable from Claude Desktop.
import { parseArgs } from 'node:util';
import { isAbsolute, resolve } from 'node:path';
import { t } from '../i18n/en.mjs';
import { defaultDataDir } from './layout.mjs';
import { EventsAdminError, applyRetention, deleteAll, deleteProject, rebuild, status } from './manage.mjs';

let values, positionals;
try {
  ({ values, positionals } = parseArgs({
    allowPositionals: true,
    strict: true,
    options: {
      data: { type: 'string' },
      project: { type: 'string' },
      days: { type: 'string' },
      confirm: { type: 'string' },
      json: { type: 'boolean', default: false }
    }
  }));
} catch {
  console.error(t('engine.errors.badArguments'));
  console.error(t('engine.usage'));
  process.exit(1);
}

const data = values.data ? (isAbsolute(values.data) ? values.data : resolve(values.data)) : defaultDataDir();
const print = (result, lines) => {
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else for (const line of lines(result)) console.log(line);
};

try {
  switch (positionals[0]) {
    case 'status':
      print(await status({ data }), rows => [
        t('engine.messages.dataDir', { dir: data }),
        ...rows.map(r => (r.present
          ? t('engine.messages.statusLine', { project: r.project, files: r.files, bytes: r.bytes, records: r.records, malformed: r.malformed, oldest: r.oldest ?? t('engine.messages.none'), newest: r.newest ?? t('engine.messages.none'), key: r.key ? t('engine.messages.yes') : t('engine.messages.no') })
          : t('engine.messages.statusEmpty', { project: r.project })))
      ]);
      break;
    case 'retention': {
      const days = values.days === undefined ? undefined : Number(values.days);
      print(await applyRetention({ data, days }), r => [t('engine.messages.retention', { count: r.removed.length, cutoff: r.cutoff })]);
      break;
    }
    case 'rebuild':
      print(await rebuild({ data, project: values.project }), r => [t('engine.messages.rebuilt', { projects: r.rebuilt.join(', ') || t('engine.messages.none') })]);
      break;
    case 'delete':
      if (!values.project) throw new EventsAdminError('engine.errors.missingOption', { name: '--project' });
      print(await deleteProject({ data, project: values.project, confirm: values.confirm }), r => [t(r.deleted ? 'engine.messages.deleted' : 'engine.messages.nothingToDelete', { project: r.project })]);
      break;
    case 'delete-all':
      print(await deleteAll({ data, confirm: values.confirm }), r => [t('engine.messages.deletedAll', { projects: r.deleted.join(', ') || t('engine.messages.none') })]);
      break;
    default:
      console.log(t('engine.usage'));
      process.exit(positionals[0] === undefined || positionals[0] === 'help' ? 0 : 1);
  }
} catch (e) {
  console.error(e instanceof EventsAdminError ? e.message : t('engine.errors.unexpected'));
  process.exit(1);
}
