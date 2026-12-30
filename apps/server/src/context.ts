import type { AuditLog } from './audit.js';
import type { ApiKeys } from './apikeys.js';
import type { WorkspaceEvents } from './events/service.js';
import type { Machines } from './machines.js';
import type { Idempotency } from './idempotency.js';
import type { OAuthProvider } from './auth/providers.js';
import type { Config } from './config.js';
import type { Encryptor } from './crypto.js';
import type { Db } from './db/client.js';
import type { DeskService } from './desk/service.js';
import type { PushService } from './push/service.js';
import type { Mailer } from './mail.js';
import type { Hub } from './realtime/hub.js';
import type { CollabService } from './collab/service.js';
import type { FlowService } from './sessions/flow.js';
import type { AgentService } from './agents/service.js';
import type { TaskService } from './sessions/service.js';
import type { SubagentService } from './sessions/subagents.js';
import type { AppleSignIn } from './auth/apple.js';
import type { Projects } from './projects/service.js';
import type { Organizations } from './organizations/service.js';
import type { Experiments } from './experiments/service.js';

export interface AppContext {
  config: Config;
  db: Db;
  enc: Encryptor;
  mailer: Mailer;
  providers: Partial<Record<'github' | 'google', OAuthProvider>>;
  hub: Hub;
  sessions: TaskService;
  agents: AgentService;
  collab: CollabService;
  flow: FlowService;
  subagents: SubagentService;
  desk: DeskService;
  push: PushService;
  audit: AuditLog;
  idempotency: Idempotency;
  apiKeys: ApiKeys;
  events: WorkspaceEvents;
  machines: Machines;
  projects: Projects;
  organizations: Organizations;
  experiments: Experiments;

  apple: AppleSignIn;
}
