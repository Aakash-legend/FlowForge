import type { NodeHandler } from '../types.ts';
import { llm } from './llm.ts';
import { http, httpMethod, isWrite } from './http.ts';
import { transform, conditional, delay, webhookTrigger, loop, merge, approval } from './basic.ts';
import { agent } from './agent.ts';
import { discord, telegram, notion, github, airtable } from '../../integrations/keyed/index.ts';
import { gmail, slack, sheetsRead, sheetsWrite } from './integrations.ts';
import { kbQuery } from './kb.ts';

// Block metadata for taint tracking and dry run, kept here rather than in each handler.
const source = (h: NodeHandler, when: NodeHandler['taintSource'] = () => true): NodeHandler => ({ ...h, taintSource: when });
const sink = (h: NodeHandler, service: string, target: (c: Record<string, any>) => unknown): NodeHandler => ({
  ...h,
  sideEffect: (c) => ({ service, target: String(target(c) ?? '') }),
});

export const handlers: Record<string, NodeHandler> = {
  llm,
  // Responses are outside text; anything but a read is a write.
  http: { ...source(http), sideEffect: (c) => (isWrite(httpMethod(c)) ? { service: 'HTTP', target: `${httpMethod(c)} ${c.url}` } : null) },
  transform,
  conditional,
  delay,
  loop,
  merge,
  approval,
  // Tool results (web pages, documents, other pipelines) are outside text.
  agent: source(agent, (c) => Array.isArray(c.tools) && c.tools.length > 0),
  webhook: source(webhookTrigger),
  gmail: sink(gmail, 'Gmail', (c) => c.to),
  slack: sink(slack, 'Slack', (c) => c.channel),
  sheetsRead: source(sheetsRead), // anyone who can edit the sheet controls its text
  sheetsWrite: sink(sheetsWrite, 'Google Sheets', (c) => `${c.spreadsheetId} ${c.range || 'Sheet1!A1'}`),
  kbQuery: source(kbQuery),
  discord: sink(discord, 'Discord', () => 'webhook from the saved credential'),
  telegram: sink(telegram, 'Telegram', (c) => `chat ${c.chatId}`),
  notion: sink(notion, 'Notion', (c) => `database ${c.databaseId}`),
  github: sink(github, 'GitHub', (c) => `${c.repo} (new issue)`),
  airtable: sink(airtable, 'Airtable', (c) => `${c.baseId}/${c.table}`),
};
