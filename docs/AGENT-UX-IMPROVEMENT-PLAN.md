# Agent, Model, and Work Organization UX Improvement Plan

## Executive summary

The plan has two deliberately separate tracks:

1. **Immediate correctness track:** remove payment UX from normal use, stop pretending unconfigured agents are ready, make agent setup explicit, and fix the mismatch between “add AI teammate” and actually delegated execution. This product-facing slice is now implemented, including deletion of the managed-payment server internals; real-harness smoke verification remains.
2. **Architecture track:** refactor directly toward an authenticated organization/lab product with multi-repo workspaces, durable collaborative projects, and task-centric work. Sessions/runs become internal execution substrate rather than primary user-facing objects. Swarm orchestration has been removed. Core organization/project authorization and first-class machine-run connector execution slices also exist; the remaining architecture work is hardening those slices, completing repository/credential authorization, and performing the project/task refactor.

Important product decisions now fixed:

- Kovan is expected to require sign-in. The first real deployment may be a hosted academic-lab instance where only lab members and explicitly invited collaborators should have access.
- Full organization/lab members can access every project in the organization.
- External collaborators can access only projects they were explicitly invited to.
- There is no valuable existing workspace/session data to preserve. We can rename and refactor directly without backward-compatible APIs, id preservation, dual writes, or migration adapters for current local data.
- Kovan-managed swarm orchestration is dropped for now. Multiple agents can still work independently on separate tasks/lanes, but Kovan should not ship a lead/worker swarm feature.
- The built-in Kovan agent remains a first-class optional harness for people who want OpenRouter/custom-provider usage, including JevRouter-style model choice. Users are not forced into it if they prefer Devin, Claude Code, Codex, Antigravity, or another harness.
- Write scope is initially guidance, not a hard sandbox guarantee. The more important requirement is observability: Kovan should know what each agent did, where it ran, what changed, and whether it touched repositories outside the intended target.

## Non-goals for the first implementation

- No hosted paid model usage, cards, invoices, markup, team billing, or payment onboarding.
- No Kovan-managed swarm orchestration.
- No backward compatibility with the current empty/throwaway local workspaces and sessions.
- No signed-out local-only product mode requirement. Development conveniences are fine, but the product can assume sign-in.
- No hard guarantee that an external harness cannot write outside its intended repository.
- No direct multi-repository write execution as a supported workflow; start with read-many/write-one guidance and linked child tasks.
- No independent AI teammate identities with their own portable credentials. Teammates execute through host/machine-scoped configurations.
- No cosmetic rename without changing the underlying object model.

## Product principles

1. **No payment UX in this distribution.** Kovan should not offer hosted paid model usage, cards, invoices, markup, monthly payment caps, or team billing.
2. **Cost visibility is still useful.** Provider-reported token usage and estimated API-equivalent costs can remain as observability, but must not be framed as Kovan billing. Subscription/seat usage should be shown as usage, not pretend dollar spend.
3. **Authentication is part of the product.** People sign in to Kovan so project access, invitations, audit history, and hosted deployment access control can work.
4. **Organization members are trusted by default; collaborators are explicit.** Full lab/org members can access every project. External collaborators have no default project visibility.
5. **Nothing is “ready to execute” until it is executable.** A harness without an authenticated account, a model without a provider, and an AI teammate without a runnable backend are configuration drafts, not ready execution agents.
6. **No hidden defaults that cannot work.** Do not pre-populate Claude Code, Codex, Kovan, or any other agent in the user’s execution order before the user has configured it.
7. **Planning is first-class work.** People and agents need a place to discuss, shape, critique, and decompose a project before implementation tasks exist.
8. **Context scope and write scope are different.** An agent may need to read many repositories while normally writing one.
9. **Observability beats false enforcement.** If Kovan cannot reliably sandbox a harness, it must not pretend to. It should instead make intended scope clear and record what actually happened.
10. **Every failure must become a visible next step.** If starting work fails, the UI must say which layer failed: repository binding, checkout/worktree, authentication, model availability, process launch, or server join.

## Object model to make explicit

The UI and docs should consistently use these target definitions. Some require refactoring; do not pretend the current implementation already matches them.

| Concept              | Meaning                                                                                                                                                                | Examples                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Organization / lab   | The hosted tenancy and membership boundary. In the initial deployment this is the academic lab                                                                         | `walker-lab`                                                          |
| Organization member  | A full member of the lab/org who can access every project                                                                                                              | a lab student, postdoc, or staff member                               |
| Collaborator / guest | An external person with access only to explicitly invited projects                                                                                                     | a collaborator at another university                                  |
| Workspace            | A multi-repository working environment: related repos plus machines, integrations, credential references, tools, and shared context                                    | “vertebrate evolution workspace”                                      |
| Experiment           | A lightweight pre-project exploration: an organization-scoped conversation plus a free-form directory in the experiments repository before a real project is warranted | “can we detect selection from this alignment?”                        |
| Repository           | One Git repository. A repository may belong to many workspaces and can be context and/or a write target                                                                | `acme/web`, `acme/api`                                                |
| Project              | A durable collaborative workstream inside a workspace: discussion, spec/plan, people, agent contributors, and tasks                                                    | “mobile checkout redesign”                                            |
| Project participant  | A person or collaborator with an explicit relationship to a project. Full org members have implicit visibility; guests need this or an accepted invitation             | Dana as owner, Maya as collaborator                                   |
| Task                 | A durable unit of work in a project. This replaces “session” as the primary user-facing work object                                                                    | “implement OAuth login”                                               |
| Run / agent session  | Internal execution/resume state for an agent working on a task. External CLI/ACP sessions belong here, not in the primary product vocabulary                           | Devin ACP session, Claude transcript                                  |
| Host machine         | A computer registered by a person or lab that can execute agent configurations through Kovan desktop or an agent connector                                             | Dana’s laptop, shared lab workstation                                 |
| Agent harness        | The executable program that can perform work                                                                                                                           | Kovan built-in agent, Claude Code, Codex, Devin, Antigravity          |
| Agent account        | The authenticated identity/configuration a harness runs under                                                                                                          | “This computer’s Devin”, “Work Claude”                                |
| Model                | The model or model choice used by a harness/provider                                                                                                                   | Devin default, a pinned Devin model, Claude Sonnet through OpenRouter |
| Agent configuration  | A host-scoped runnable combination of machine + harness install + account/key reference + model + permission defaults. It is not portable to another machine           | “Devin / This computer / default”                                     |
| AI teammate          | A reusable persona/contributor with instructions and permissions. It may advise during planning and/or execute tasks when bound to a runnable configuration            | “Maya, full-stack developer”                                          |
| Lane                 | One participant’s live execution stream inside a task                                                                                                                  | Dana’s lane, Maya’s lane                                              |
| Plan step / subtask  | One owned, ordered unit of work inside a task or project plan                                                                                                          | “Implement the API endpoint”                                          |
| Harness subagent     | An implementation detail inside a particular harness/run. Kovan does not currently orchestrate its own swarm                                                           | a Devin-internal subtask                                              |

A useful diagram or compact explanatory card should appear in Getting Started, the Agents settings empty state, project creation, and the first task creation flow.

## Hosted organization and project access model

### Authentication

Kovan can require sign-in. This is appropriate for the initial hosted academic-lab deployment because access control, invitations, audit history, and collaboration identity all depend on authenticated users.

Kovan sign-in is distinct from harness authentication:

- signing into Kovan identifies the person to the hosted application;
- signing into Devin/Claude/Codex/etc. authorizes a particular machine/harness to run that agent;
- configuring OpenRouter or another provider authorizes the built-in Kovan agent on a particular host.

The UI should not conflate these three sign-ins.

### Membership classes

Use a simple organization membership model:

| Class                          | Meaning                                                                                                                                      |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Owner/admin                    | Can administer organization settings, people, shared infrastructure, and all projects; can invite collaborators to any project               |
| Full member / lab member       | Can access every project, create workspaces/projects, manage their own machines/agents, and invite collaborators to projects they own/create |
| Collaborator / guest           | Can access only projects they were explicitly invited to; may still use/manage their own machine and agent configuration for that work       |
| Service/API identity if needed | Machine- or integration-scoped access, separate from human membership                                                                        |

A collaborator may need a guest membership row for authentication/tenancy, but that must not imply full organization membership or default visibility.

Hosted access must not be open registration followed by implicit membership. Signing in with an email address should create at most an unaffiliated identity until the person is invited/approved. The deployment needs an explicit bootstrap path for the first owner/admin, then invitation/approval flows for everyone else. Collaborator invitations should identify the inviter/project, expire, be revocable, and record acceptance.

### Project visibility rule

Initial rule:

- every full organization member can view and join every project in the organization;
- every collaborator/guest can access only projects where they have an accepted explicit invitation/participation;
- project participation can still affect editing/delegation rights, but lack of participation does not hide a project from a full organization member;
- collaborators should see people/participants relevant to their projects, not the entire organization directory unless explicitly granted broader access.

This is deliberately simpler than a general private-project system. If private lab-member projects are needed later, add a project visibility mode deliberately rather than weakening the collaborator rule.

### Visibility matrix

| Artifact/capability                                  | Full org member                               | Collaborator/guest                                                         |
| ---------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------- |
| Project list/metadata                                | All projects                                  | Invited projects only                                                      |
| Project discussion/spec/tasks/proposals              | All projects                                  | Invited projects only                                                      |
| Task transcripts/runs/comments                       | All projects                                  | Invited projects only                                                      |
| Organization people directory                        | Yes                                           | No; only relevant project participants                                     |
| Workspace metadata needed for project context        | All workspaces                                | Only workspaces containing invited projects, limited to necessary metadata |
| Repository metadata needed for project context       | All project-associated repos                  | Only repositories used by invited projects                                 |
| Create workspaces/projects                           | Yes                                           | No by default                                                              |
| Invite collaborators                                 | Project owner/creator; admins for any project | Only if explicitly given project-owner-like permission                     |
| Personal machine/agent configuration management      | Own machines/configs                          | Own machines/configs, limited to invited-project work                      |
| Shared machine/credential administration             | Admin/operator roles only                     | No by default                                                              |
| Agent execution using own configured machine/account | Subject to task/project role                  | Subject to invited project role                                            |

### Creation and resource ownership rules

Organization administration should not bottleneck ordinary lab work:

- any full organization member can create a workspace or project for work they are involved in;
- full members can connect repositories to workspaces they create using repository credentials/integrations they are personally authorized to use; shared organization credentials remain operator/admin-controlled;
- the project creator is initially the project owner;
- a project owner/creator can invite collaborators to that project;
- organization admins can invite collaborators to any project;
- collaborators do not get workspace/project creation rights by default;
- every person, including a collaborator, can manage their own host machines and agent configurations;
- organization admins manage shared lab machines, shared credentials, organization settings, and membership—not every individual’s personal laptop or Devin/Claude account.

Machine administration is therefore not synonymous with organization administration. Personal execution resources belong to the person; shared execution resources need separate operator/admin permissions.

### Workspace membership should stop being the primary user-facing authorization boundary

The current workspace viewer/commenter/editor/owner model does not match the desired lab model. In the target model:

- organization membership class determines default project visibility;
- project participation/invitation determines collaborator access and contribution rights;
- workspace administration/infrastructure permissions determine who can manage repos, machines, credentials, and integrations;
- a person does not become a full organization member merely because they were invited to collaborate on one project.

This means the existing workspace membership authorization model should be replaced rather than layered with exceptions.

### Repository access caveat

Kovan cannot revoke access someone already has through GitHub/GitLab or a local clone. Kovan can control:

- which projects/server-held artifacts they can read;
- which repositories Kovan provisions through its relay;
- which credentials/machines it makes available;
- what agents include in prompts/transcripts;
- what project activity it records and displays.

Credentials should be scoped per repository or narrowly defined credential reference. Do not use one broad token merely because a repository is attached to multiple workspaces.

## Original implementation findings — now mostly resolved

This section condenses the pre-refactor audit that motivated the current plan. It is retained as context, not as a description of the present product.

- **Sessions were ambiguous.** A session was simultaneously a live collaborative room, an executable task container, and sometimes a project/workspace identity. **Current status:** still substantially true. Machine runs are now first-class execution records, and sessions can link to projects, but durable project/task decomposition remains future work.
- **Legacy readiness semantics blurred billing, configuration, and failover.** Agent order and billing state influenced whether work appeared usable. **Current status:** fresh desktop installs require explicit agent setup; normal desktop billing UX and billing-based failover pressure were removed. Server-side billing and managed-usage internals have now been deleted as well.
- **Workspace identity was overloaded.** A “workspace” represented both a remote repository and a collaborative organization boundary. **Current status:** organizations and projects now exist, and project-linked sessions use project-aware authorization. Legacy workspace rows and repository binding still remain underneath and need the planned repository/task refactor.
- **Swarm control planes conflicted with the target architecture.** Kovan had overlapping orchestration, AI-teammate, background-runner, and swarm concepts. **Current status:** Kovan-managed swarm orchestration and persistence were removed while direct AI teammates, subagents, learnings, and lane delegation were preserved. Historical references remain only in migrations, snapshots, and old documentation.
- **External harnesses were not uniformly first-class.** The older detached runner centered on built-in Kovan execution and external harness support was uneven. **Current status:** desktop lane execution, delegated AI-teammate execution, and machine-assigned execution can use configured harness bindings. Approval behavior and real credentialed end-to-end operation still need verification per harness.
- **Machines had no safe ownership boundary.** Machine execution risked becoming ambient workspace capability. **Current status:** machines are owner-scoped personal execution resources, with first-class machine-run assignments and owner-controlled retry/cancel. Shared machines are reserved in schema but not implemented.

Do not use the detailed pre-refactor claims removed from this section as implementation guidance. When they conflict with the codebase or the phase status below, the codebase and phase status win.

## Hosted deployment topology

The server does need a reachable network address/URL, but that does not mean everyone must use a browser as the primary interface.

There are three separate concerns:

1. **Control-plane server** — the hosted Kovan server reachable by every participant’s client/connector, for example `https://kovan.lab.example.edu` or a private VPN/LAN address. It owns authentication, organizations/projects/tasks, invitations, coordination, artifact metadata, events, and run assignments.
2. **Primary user client** — Kovan desktop can be the main interface for lab members: editor, projects/tasks, agent setup, machine connector, and execution host in one app.
3. **Browser surface** — useful for invite acceptance, account setup, lightweight review/commenting, and download instructions. It does not need to be the primary daily interface initially.

A workable desktop-first deployment is therefore:

- run the server at a reachable URL with TLS and no open registration;
- lab members install Kovan desktop and sign it into that server;
- their desktop acts both as the user interface and as their personal machine connector;
- ordinary collaboration happens inside desktop without requiring everyone to use the web app;
- browser pages remain available for email invite acceptance, authentication handoff, and installation/download instructions.

External collaborator flow:

1. A project owner or admin invites them by email to a specific project.
2. The email links to the hosted invite page.
3. They authenticate/accept the invitation.
4. The invite completion page instructs them to install Kovan desktop/connector if they need to run agents or work with local code.
5. After installation and sign-in, the invited project appears in their desktop app.
6. If they only need lightweight discussion/review, a browser interface can eventually suffice, but agent execution always requires a local connector on the machine that should run the agent.

Network exposure requirement:

- The server must be reachable from every participant’s desktop/connector.
- It may be public internet-facing with TLS/authentication, or private to a lab VPN/LAN if all participants—including external collaborators—can use that private network.
- If external collaborators are not on the VPN/LAN, the server needs an internet-reachable endpoint even if sign-up is closed.
- Participant laptops do **not** need public exposure; their connectors make outbound connections to the server.

## Personal machines and server-hosted execution

A hosted Kovan server cannot directly execute Devin or another CLI on someone’s laptop. The laptop needs a Kovan-controlled execution connector: initially Kovan desktop and/or a lightweight always-on connector signed into the hosted server.

Target flow:

1. The person signs into Kovan on the web/desktop.
2. Their laptop runs the Kovan desktop app or lightweight agent connector.
3. The connector signs in and makes an outbound authenticated connection to the hosted server; the server does not need inbound network access or SSH to the laptop.
4. The connector advertises machine identity, owner, online status, available repositories/checkouts, installed harnesses, and host-scoped agent configuration capabilities.
5. The server stores machine/capability metadata and secret references, not the raw Devin/Claude/provider credentials.
6. When the person chooses `Devin — this laptop — default` and delegates work, the server creates/queues a run assignment for that machine.
7. The connector claims the assignment, materializes the checkout/worktree/context, starts the harness locally, and streams status/events/diff/activity back to the server.
8. If the laptop is offline or the connector is not running, the run is visibly queued/unavailable rather than silently failing.

Personal machines should default to owner-only dispatch. A collaborator may use their own laptop for invited project work, but project authorization still limits what tasks/repositories may be assigned to that machine. Shared lab machines are a separate resource class with explicit operator/admin control. Machine access is remote-code-execution capability and must never be granted merely because someone can view a project.

This model means the browser-hosted UI can coordinate work while execution remains on personally controlled machines. It also explains why a user may need both the hosted web sign-in and a running connector on the machine that should execute agents.

### Personal-machine implementation state and gaps

The server-side ownership foundation and an initial desktop connector execution path are now in place:

- machines have explicit human owners, personal/shared access classes, connector versions, owner-scoped names, online state, harness/repository capability metadata, and heartbeats;
- machine API keys currently act for the person who created them;
- personal machine listing and both explicit and `auto` dispatch are owner-filtered;
- owners can remove their own machines;
- the desktop connector registers and heartbeats outward, advertises repositories/harnesses, receives assigned work, materializes checkouts, starts the requested harness/model locally, and reports startup failure without uploading secrets;
- machine-assigned sessions create first-class `machine_runs` rows carrying instructions, portable harness/model choices, lifecycle status, attempts, claim identity, process ids, errors, and cancellation state;
- lane `turn_end` events mark machine runs ended, while startup and harness errors are surfaced on the session;
- connectors atomically claim queued runs, heartbeat active run leases, process cancellation requests, and report started/failed/cancelled lifecycle; stalled work can be retried explicitly by the machine owner;
- machine-run startup/failure changes are announced to session clients.

This is close to the intended assignment architecture, but not production-complete. The missing pieces are:

1. truthful model/account capability advertisement, so API and phone clients can choose among actual host-scoped configurations rather than inferring them;
2. automatic recovery policy; reassignment to another machine is now explicit owner action, same-machine retry remains;
3. explicit queued/offline behavior rather than refusing assignment creation whenever the machine is unavailable;
4. complete status/event/diff streaming shaped for browser observation of laptop execution;
5. lease-expiry sweeps for abandoned claims/runs beyond manual owner retry;
6. credential-scope UI making clear that an API key created by a person may authorize remote-code execution on that person's machine.

The schema reserves a shared-machine access class, but shared lab machines and operator grants are intentionally not implemented yet. Do not describe shared-machine support as available merely because the enum exists.

Credential handling needs to distinguish two cases:

- **Harness/provider credentials** such as Devin, Claude, OpenAI, or OpenRouter keys stay on the host whenever possible; the server stores only configuration references/metadata.
- **Git repository credentials** may need broader availability if the server relay or another machine must clone/fetch/push. Kovan must not silently upload local git credentials. The user explicitly chooses whether a machine may use local-only git credentials or whether a narrowly scoped credential is stored/provisioned for server/relay use, and the UI shows which mode is active.

A repository already present and readable on the selected machine can be used locally without server-side credentials. Missing credentials or missing checkouts should produce explicit choices rather than silent failure.

## Agent and model settings redesign

### Replace the current AI settings sections with three clearer sections

#### 1. Agents

Purpose: configure things that can execute work.

Contents:

- installed harness detection: Kovan built-in agent, Claude Code, Codex, Devin, Antigravity;
- harness account setup;
- runnable host-scoped agent configurations;
- default/fallback ordering, but only after at least one valid configuration exists;
- permissions and failover behavior.

Recommended empty state:

> No runnable agents yet. Choose an installed agent, connect its account or model provider, then add it here. Kovan will not use an agent you have not configured.

#### 2. Model providers

Purpose: configure credentials/endpoints used by the built-in Kovan agent or compatible providers.

Contents:

- OpenRouter key;
- custom OpenAI-compatible providers;
- provider health and available models;
- informational provider-reported usage/cost;
- built-in Kovan agent default model selection.

Remove payment selection from this page. The built-in Kovan agent remains supported: it can use OpenRouter/custom providers and JevRouter-style model routing for people who prefer that workflow or do not have a dedicated external harness.

#### 3. Model catalog

Purpose: browse/select models available through configured providers.

This can remain a separate section, but its description must say it is a catalog for the built-in Kovan agent and custom/OpenRouter providers, not a hosted Kovan billing surface. External harness model catalogs belong in the harness configuration because they are account/host-specific.

### Remove billing surfaces

Remove or hide:

- Settings navigation item `Billing & usage`;
- `Pay for models through Kovan`;
- `Team billing`;
- monthly payment allowance/cap controls;
- Stripe/card setup and invoices;
- “provider cost × 1.05” / markup language;
- `modelBilling` choices such as “My key, else Kovan” and “Kovan billing”;
- paid/failover warnings that distinguish subscriptions from Kovan paid usage.

Keep, but relabel as informational and precise:

- provider-reported metered usage;
- estimated API-equivalent token costs where useful for comparing models;
- subscription/seat usage as usage, not pretend dollar spend;
- workspace/project/task usage summaries.

Server-side plan:

1. Remove all desktop/web payment entry points and make payment APIs unreachable by default.
2. Stop using billing state in readiness, failover, team, swarm remnants, or model-selection decisions.
3. Remove Stripe configuration requirements from local/self-hosted setup.
4. Delete billing routes/tests or place them behind an explicit unsupported commercial-service feature flag. Since there is no valuable billing data in this deployment, there is no need for a careful historical-payment migration.

## Agent setup flow redesign

### A. Start with an empty execution order

- Change the default `agentOrder` to empty.
- Allow the order list to be empty; remove the “cannot remove last item” constraint.
- Disable “Auto” until at least one runnable configuration exists.
- If no runnable agent exists, the composer should show a clear setup state rather than a model/agent picker full of unusable choices.

Because existing local data is disposable, migration behavior can be simple: drop invalid/unconfigured entries rather than building elaborate migration UI.

### B. Separate detection, authentication, and use

The Agents page should be organized as a checklist:

1. **Detected on this machine** — binary/path/version.
2. **Connected account** — which identity/account Kovan may use.
3. **Model choice** — harness default or explicit model.
4. **Ready to use** — passes a real lightweight readiness check.
5. **Used by default** — optional ordering/failover.

Status labels should be precise:

- `Not installed`
- `Installed, account not connected`
- `Connected, not added to default agents`
- `Ready`
- `Unavailable: <reason>`

Avoid “Terminal only” unless the user is told exactly what capability is missing.

### C. Add a guided first agent setup

A single modal or wizard should complete the minimum path:

1. Choose an installed harness.
2. Use this computer’s existing sign-in or add a separate account.
3. Choose default or a validated model.
4. Run a test prompt/session health check.
5. Save as a runnable configuration.
6. Optionally make it the default.

The Getting Started step should link directly to this wizard, not drop the user into the broad Agents settings page.

### D. Treat agent configurations as host-scoped capabilities

An agent configuration is valid only in context:

- machine/host;
- harness binary/installation;
- account/key reference;
- model choice/catalog availability;
- permission defaults;
- harness capabilities.

A configuration valid on one desktop or connector host is not automatically valid on another machine. Delegation must choose both the host and the configuration available there. Kovan should reference configured accounts/keys without copying personal provider keys or CLI credentials to the server or unrelated machines. Server-side validation can enforce schema and consistency, but only the selected host can truly verify sign-in, binary availability, model catalog access, and process startup.

## AI teammate redesign

### Proposed model

An AI teammate should have:

- name;
- role/persona instructions;
- permission mode;
- optional delegation preferences/constraints;
- optional usage guardrails;
- project participation/delegation rules.

Separate two capabilities that are currently conflated:

1. **Planning contributor** — can be invoked to critique a spec, summarize discussion, generate a plan, or propose tasks. How this executes is settled by the 4.2b+4.3 design decisions: a mention runs the teammate as a persistent harness session on its owner's machine; mentioning someone else's teammate is a request they approve. (This supersedes the earlier idea of borrowing the invoker's configuration without consent, which violated the personal-machine consent model.)
2. **Delegated executor** — can be assigned runnable work and start its own lane. This requires an explicit valid host-scoped execution binding.

Execution binding is host-scoped rather than a portable property of the teammate. A participant lane may store harness/model preferences, while the executing host resolves the local account/binary when work starts. When no preference exists, inherit the host’s current first runnable agent configuration. This avoids pretending a teammate has its own independent runtime when it actually executes on a specific host machine/account.

AI teammates must not be unconditional workspace editors. Their effective access should be constrained by the project/task they are participating in and by the delegating user/host permissions. They are automation personas, not full organization members.

### Creation flow

Make adding an AI teammate a two-step wizard:

1. **Persona**: name, ready-made role or custom instructions, permission mode.
2. **Execution**: choose how it runs when delegated work, with only validated runnable options.

If no runnable agent configuration exists, do not mark the teammate as executable. Either:

- allow creation explicitly as a planning/persona draft with a visible “Needs agent setup before delegation” state; or
- block creation in flows whose purpose is autonomous execution.

The key is honesty: a persona may assist planning through the invoker’s configured agent, but it must not appear ready for delegated execution until it has a valid runtime path.

### Replace freeform model input

- Use a select populated from validated models for the chosen harness/provider.
- For external CLIs, use their live catalog when available; otherwise allow “default” and clearly say the CLI chooses.
- For the built-in Kovan agent, use the configured OpenRouter/custom-provider catalog and allow JevRouter-style routing where appropriate.
- Do not accept arbitrary text unless an advanced custom-provider flow explicitly requires it.
- Validate server-side schema/consistency and host-side executability.

### Clarify relationship to projects, tasks, and lanes

In the UI:

- AI teammate templates/personas may be reusable across an organization or workspace;
- adding one to a project makes it a planning participant/contributor, not necessarily an autonomous executor;
- delegating a task to one creates a lane for that teammate;
- the lane runs on a specific host machine using a specific host-scoped agent configuration;
- multiple agents may work independently on separate tasks/lanes, but there is no Kovan-managed swarm.

Suggested copy:

> AI teammates are reusable personas. They can advise during planning, but they do not execute work by themselves. When delegated a task, they run as a lane on the selected machine using a validated agent configuration.

## Workspace/project/task architecture decision

### Target hierarchy

```text
Organization / lab     authenticated tenancy and membership boundary
  → Workspace          multi-repo working environment
    → Project          durable collaborative workstream
      → Task           durable unit of work
        → lanes/runs/harness-internal subagents
```

Do **not** make Session a primary user-facing peer concept. A session is a persistent session in the underlying harness (see the 4.2b+4.3 design decisions); Kovan's session UI is a management/monitoring window into those harness sessions, not a separate durable object users must understand. The user-facing objects are the project, its plan, its conversation, and its tasks.

Because there is no valuable existing data, the schema-level parts can be direct refactors. Note the refinement from the 4.2b+4.3 decisions: this is a demotion/re-layering of sessions behind tasks more than a simple rename — sessions persist as mirrors of harness sessions. The original directness principles:

- rename/replace session schema and APIs directly rather than maintaining compatibility adapters;
- do not preserve current session IDs as a product requirement;
- reset local development databases if helpful;
- update desktop, server, CLI, connectors, web, realtime events, and tests together in the monorepo;
- do not build migration shims for external consumers until real users/data exist.

The no-backward-compatibility window ends once the hosted lab pilot creates real data. Before that pilot, establish normal migration discipline so future refactors do not repeat this wipe-and-rebuild assumption.

### Project as a collaborative planning space

A project must be useful before implementation tasks exist. It should provide:

- a project overview/spec that can evolve;
- discussion/chat involving people and agents;
- a collaborative planning mode;
- a Markdown spec/plan artifact;
- a task list/plan with proposals, dependencies, owners, and states;
- project activity/history;
- a fluid set of full-member participants and explicitly invited collaborators.

The planning mode should support at least:

1. writing or importing a natural-language description;
2. asking an agent to critique the plan;
3. asking an agent to generate a proposed spec/plan;
4. asking an agent to propose tasks and dependencies;
5. humans editing, reordering, accepting, rejecting, or merging proposals;
6. delegating tasks to people or agents only when the work is ready.

### Project artifact storage decision

Use different storage for different artifact types:

- **Project conversation/chat:** project-scoped conversation records for people and agents, durable by default so the project history remains reviewable. Raw agent run transcripts/logs can be bulkier and may have separate retention rules, but the project conversation, decisions, spec, and accepted tasks must not silently expire. If reusing the existing encrypted transcript/event pipeline is straightforward, reuse it; otherwise do not block the first implementation on new cryptography. The hard requirement is correct project authorization, ordering, attribution, retention behavior, and reviewability. Do not claim end-to-end encryption unless that is actually implemented.
- **Spec/plan:** durable Markdown document content with authorship and revision history. It should be exportable/visible as `.md`, not buried in chat.
- **Tasks/proposals/dependencies:** relational records linked back to the conversation/spec revision that motivated them.
- **Agent-generated proposals:** stored as proposal artifacts and clearly marked as proposals until accepted by a person.

The important implication is that encryption at rest and authorization solve different problems. Encryption/retention management can reduce operational exposure of sensitive agent output, but it does not enforce who may read a project inside the hosted application; server-side project authorization does. Since the first deployment is a trusted hosted lab service, prioritize correct access enforcement and artifact linkage. Reuse existing transcript encryption where practical rather than inventing a second secret-management system.

This satisfies the core requirement: people and agents can chat, produce a Markdown plan, and keep track of the chat, the plan, and agreed tasks. It avoids losing decisions in an unstructured transcript.

Because multiple people may edit/comment concurrently, the first version needs explicit authorship, revision history, and predictable conflict behavior. A full collaborative editor/CRDT is not required initially, but silent last-write-wins loss of a spec is not acceptable. A simple revision/conflict flow is sufficient for the prototype.

### Early experiment workstreams

A common lab workflow does **not** begin with an implementation project. Someone has an idea or research question, needs to discuss it, inspect or collect data, sketch an approach, and perhaps write/run a few scripts before knowing whether a project is warranted at all.

Slice 5's target is therefore a lightweight **experiment**, organization-scoped and independent of implementation projects initially. It deliberately provides only:

- an idea/title/summary and simple active/archived lifecycle;
- a stable directory in the organization's experiments repository;
- durable discussion involving people and agents;
- agent help with feedback, notes, scripts, data, or execution inside that directory;
- owner approval before someone else's agent or machine is borrowed.

The directory is free-form. Kovan must not impose note formats, questions, decisions, proposal taxonomies, scratch-run schemas, or generated canonical files until real usage proves that structure is useful. If an idea eventually deserves implementation work, promotion should likewise be designed from evidence rather than carried over as speculative workflow machinery.

Do not block the core project/task refactor on experiments, but keep authorization, machine execution, and repository containment compatible with them.

### Multi-repo direction

Introduce **Repository** as a first-class backend concept rather than treating the workspace itself as the repo.

Target model:

```text
Organization
  → Repository         canonical repo identity within/for the organization

Workspace
  ↔ workspace_repositories
    → Repository       many-to-many: one repo may belong to many workspaces
```

Tasks should distinguish:

- **context repositories**: repositories the agent may read/search/use for context;
- **write target**: the repository where the task is expected to produce changes.

Initial execution guidance: **read many, write one**.

A task may use several workspace repositories as context but normally has one primary write target, one branch/changeset, and normally one PR. If a logical piece of work needs writes in multiple repos, represent it initially as linked/coordinated child tasks under the same project or parent task. Dependencies between those child tasks can express ordering, but Kovan should not imply transactional multi-repository merging.

Do not box the implementation into a permanent single-write corner:

- use repository arrays/join tables rather than singular repo fields in new APIs;
- model branch/PR/diff state as per-target change sets, even if only one target is initially recommended;
- keep context repositories separate from write targets;
- repo-qualify file paths in project/task/comment/memory/lock/live-work APIs so overlap detection only treats the same repository+path as a direct write conflict.

### Write scope is guidance; observability is required

Kovan should tell the agent which repository is the intended write target, but initially this is a policy/instruction rather than a guaranteed sandbox boundary. External harnesses have different sandboxing models, and the user does not need Kovan to promise hard isolation.

The required product capability is observability:

- which host/machine and agent configuration ran;
- which external CLI/ACP session/run id was used;
- which repositories and revisions were supplied as context;
- which repository was the intended write target;
- which files changed, where, and in which repository;
- commands/tool activity where available;
- branches, commits, diffs, checks, and PRs produced;
- whether the agent appears to have touched a repository outside the intended target.

If a write outside the intended target is detected, Kovan should show it as a deviation, not hide it. If the harness does not provide enough information to know, the UI must say the write scope is unverified rather than falsely reporting compliance.

### Multi-repo execution environment

Each task run should have:

- one primary write checkout/worktree for the target repository and branch;
- zero or more context repository checkouts/materializations;
- a repo map given to the agent: name, path, role (`context` or `write`), branch/revision, and intended write permission;
- context revisions recorded for reproducibility, preferably pinned commits or clearly labeled moving branches;
- machine scheduling that verifies the write repository and needed context repositories are available on the selected host, or reports a precise missing-repository error;
- graceful behavior when a context repo is unavailable: the user chooses whether the task may proceed with reduced context;
- post-run change detection and reporting even when write-scope enforcement is only advisory.

Where feasible, context repositories should be read-only worktrees/clones rather than the user’s live checkout. Read-only materialization is still useful even if it is not a complete sandbox guarantee.

### Task lifecycle replaces session lifecycle

The user-facing lifecycle should be task-oriented:

- `Draft` — being shaped;
- `Ready` — specified and available to pick up;
- `In progress` — one or more lanes/runs active;
- `Blocked` — needs a decision, approval, person, or dependency;
- `In review` — changes produced and awaiting review/merge;
- `Done` — accepted/merged or otherwise completed;
- `Cancelled` — intentionally abandoned;
- plus archival/deletion semantics for cleanup.

“Pause agents”, “stop this run”, “leave this task”, and “delete task history” are separate actions. They should not be conflated into the current ambiguous leave/end/delete session cluster.

Projects also need their own simple lifecycle—active, completed, and archived at minimum. Archiving a project should not delete repositories, task history, or transcripts. Deletion must be a separate explicit action with clear consequences.

## Project and task flow redesign

### Creating a project

Project creation should ask for:

- workspace;
- name and short goal;
- relevant repositories in that workspace;
- optional initial spec/description;
- whether to start in discussion/planning mode or create an initial task immediately;
- optional collaborator invitations.

It should not require a complete list of people, agents, or tasks upfront. Full organization members do not need invitations merely to see the project; invitations are primarily for collaborators/guests or for marking explicit ownership/participation.

### Project planning mode

The project view needs a dedicated planning surface, not just a chat transcript. It should show:

- current spec/goal as Markdown;
- open questions;
- decisions;
- proposed plan;
- proposed tasks with dependencies and suggested owners;
- discussion/chat attached to the project, plan, or specific proposals;
- agent-generated proposals clearly marked as proposals until accepted;
- revision history and authorship.

Useful actions:

- `Ask agent to critique plan`;
- `Ask agent to propose tasks`;
- `Turn proposal into task`;
- `Invite collaborator`;
- `Add full member as owner/participant`;
- `Assign/delegate when ready`.

Implementation default: planning invocations are explicit foreground or queued runs using the invoker’s selected runnable configuration, and their output is stored as a proposal/comment artifact. They should not silently become always-on autonomous project members. If asynchronous planning is desired, the user must be told where it runs and which account/model it uses.

### Creating or picking up a task

Task creation/pickup should expose:

- project and workspace;
- title/spec/acceptance criteria;
- context repositories;
- primary write repository;
- branch/worktree behavior;
- whether a Git remote is required for collaboration;
- whether the user is participating directly, watching, or delegating;
- which configured agent will run, if any.

Recommended actions:

- `Create task`;
- `Create and start`;
- `Pick up task`;
- `Delegate to agent/teammate`.

If there is no runnable agent, delegation should route into agent setup or clearly remain a human task.

### Joining or participating in a task

Replace indirect global-setting behavior with an explicit chooser:

> Join as:
>
> - Devin — This computer — default model
> - Claude Code — Work — default model
> - Kovan — OpenRouter — claude-sonnet-… or JevRouter

The chooser should list only runnable configurations. The selected configuration should be sent to the server and used when creating the lane, not reconstructed later from global composer settings.

Copy should distinguish:

- `Join task` — participate as a person;
- `Join with my agent` — start a lane with a chosen configured agent;
- `Watch` — observe without running an agent.

### Adding an AI teammate to work

The current dropdown should become an explicit flow:

1. Choose teammate/persona.
2. Choose whether it is advising in planning or executing a task.
3. For execution, show where it will run (`this machine`, a registered machine, or another host if supported).
4. Show the agent configuration it will use.
5. Confirm.
6. Show progress states: `Joining work → opening checkout → starting agent → lane live`.

Failures must map to actionable messages:

- workspace/repository not bound locally;
- no checkout/worktree;
- agent not configured;
- account signed out;
- model unavailable;
- process failed to start;
- server rejected join;
- lane stream disconnected.

Do not leave the user with only a participant row and no explanation.

### Coordination without Kovan-managed swarms

Dropping swarm support does not mean dropping isolation or parallel work. The simpler model is:

- project plans decompose work into tasks/subtasks;
- each delegated task or subtask gets its own lane/run/context;
- multiple people/agents can work independently on separate tasks;
- dependencies, handoffs, and ordering are visible in the project plan;
- file-overlap warnings and locks can still help coordinate concurrent writers, repo-qualified by repository+path;
- harness-internal subagents are treated as implementation details of a run unless a harness exposes useful structured information.

There is no automatic Kovan lead agent splitting a goal across worker agents and no Kovan-managed swarm panel in the first target implementation.

## Direct refactor shape

Because backward compatibility is not required for current data, prefer a clean target schema over adapters. A sketch:

```text
organizations
organization_memberships         owner/admin/member/guest-collaborator
workspaces
repositories                     canonical org repository identity
workspace_repositories           many-to-many workspace/repo association
workspace_repo_credentials       scoped credential references
machines                         personal/shared ownership, connector identity, online state
machine_repositories             host repo availability and checkout metadata
machine_agent_capabilities       host-scoped harness/config capability metadata
experiments                      lightweight pre-repository explorations, if the follow-up design confirms them
experiment_participants / invitations
experiment_documents / experiment_runs
projects
project_participants             explicit participants, including collaborators
project_invitations
project_documents / spec_revisions
project_conversations / events
project_task_proposals
tasks
task_participants
task_repositories                context/write associations
task_change_sets                 per-repository branch/PR/diff state
task_runs / agent_sessions       internal execution/resume records
machine_run_assignments          machine claim/lease/lifecycle and execution payload
lanes / run_events               live execution/activity streams
```

This is a sketch, not final schema. Important implementation rules:

1. Centralize project/repository authorization rather than scattering exceptions through routes.
2. Represent full-member project access as an organization-level rule; do not create fake participant rows for every member/project combination.
3. Represent collaborators as guests with explicit project participation/invitation.
4. Associate repositories canonically at organization level and allow many-to-many workspace associations.
5. Repo-qualify file paths and artifact references from the start.
6. Model task repository associations and change sets as collections even when the UX recommends one write target.
7. Keep external CLI/ACP session identifiers as run metadata, not user-facing objects.
8. Remove or refactor workspace membership roles that no longer match the access model rather than layering project exceptions on top of them.
9. Model machine ownership and dispatch authorization explicitly: personal machines are claimed by their owner’s connector credentials and default to owner-only use; shared machines require operator grants.
10. Make schema migrations correct for fresh installations now; add upgrade migrations before real lab data exists.

## Refactor risk and implementation health assessment

This is still a high-coupling refactor, even without backward compatibility. A source scan of `apps/` and `packages/`, excluding dependencies/build output, currently finds approximately:

- `workspaceId`: **121 files / 1,324 matches**;
- `sessionId`: **108 files / 1,277 matches**;
- billing/managed-payment references: **88 files / 869 matches**.

These counts are not all independent logic—many are tests, schema types, events, and repetitive references—but they show the scale of the rename/refactor.

Highest-risk areas:

1. **Authorization replacement:** moving from workspace membership to organization membership class + project participation is a semantic rewrite, not a field rename.
2. **Path identity:** paths must become repo-qualified or comments/locks/activity/file references will collide once multiple repos share a workspace.
3. **Machine and checkout binding:** desktop bindings are one workspace→one folder and session checkouts are single-root. The old `agentd` package is gone, so the next connector must be designed around explicit machine/run assignments instead of reviving incompatible background-agent assumptions.
4. **Session-centric API rename:** desktop, CLI, web, mobile/desk, realtime events, webhooks, transcripts, comments, plans, and runner state all speak session today. Breaking them is acceptable now, but they must move together.
5. **Billing removal breadth:** desktop billing entry points and readiness coupling are removed, but server payment/managed-usage schema/routes/services remain. The remaining work is semantic deletion or feature isolation, not merely hiding more UI.
6. **Observability varies by harness:** some harnesses may expose structured file/activity information, others only terminal output or git diffs. Do not promise uniform detail until verified.

The absence of migration constraints reduces risk, but it does not make the refactor small. The correct posture is direct but staged refactoring with tests and explicit rollout gates. Migration `0043` intentionally reset disposable machine registrations; that shortcut is acceptable only because there is no valuable current data. Do not repeat destructive reset migrations once real lab users exist.

## Engineering work items

### Completed or substantially completed foundation

The following slices have landed and should be treated as constraints on subsequent work rather than re-litigated:

- **Explicit agent setup:** fresh desktop installs start with no configured execution order; composer/join/start flows use explicit host-scoped harness/model/account choices; hidden global harness/model defaults were removed.
- **Billing UX removal:** desktop payment/billing setup, team billing, Stripe/card/invoice surfaces, and billing-driven readiness/failover no longer appear in normal use. Server billing internals, payment routes/services, billing tables, terminal managed-provider fallback, and stale payment copy have now been deleted; informational provider-reported usage remains.
- **Honest AI teammate semantics:** participant/planning membership is distinct from delegated work; delegation failures surface visibly; participant execution metadata is harness/model based while accounts remain local to hosts.
- **Harness-neutral delegated execution:** Claude Code/Codex use unattended detached runners; Devin/Antigravity use ACP detached execution; fake ACP integration coverage exists. A real credentialed external harness smoke matrix is still required.
- **Swarm removal:** server control plane, runner orchestration, desktop/mobile launch surfaces, shared read model, persistence tables/columns, push/activity contracts, and obsolete tests are removed. Direct AI teammates, mentions, direct lanes, machines, subagents, and learnings are preserved.
- **Personal-machine server foundation:** owner-scoped machine registration/listing/removal, owner-only personal dispatch, connector metadata/heartbeats, and assigned-session offline detection are implemented server-side.
- **Initial organization/project access:** organization membership classes, project participation/invitations, recipient-bound collaborator access, desktop organization/project management surfaces, and project-linked sessions are implemented. Project-linked session authorization is now centralized across lifecycle operations, transcripts/diffs/changes/replay/activity, lanes/steering/approvals, plans, subagents, locks/handoffs/outcomes, comments, machine retry/cancel/checkout, direct realtime subscriptions, push recipient selection, and user-visible event-stream filtering. Legacy workspace membership alone no longer opens those project-linked surfaces. Workspace-wide realtime fanout is now project-aware per recipient: authorized full organization members and explicit project participants receive project-linked session events through workspace subscriptions and reconnect journals, while legacy-only workspace members and outsiders do not. Desktop reconnects subscribe both legacy-member workspaces and workspaces containing visible projects. Unlinked legacy workspace artifacts and presence remain restricted to legacy workspace members during the bridge period. Project-linked memory entries are filtered and session-scoped, while the broader project memory/spec/chat model remains future work.
- **First-class machine assignments:** the desktop connector registers, heartbeats, advertises capabilities, materializes assigned checkouts, executes requested harness/model instructions, reports start/failure, tracks completion from lane outcomes, maintains active-run leases, distinguishes stalled harnesses, supports owner-initiated retry and reassignment to another machine (desktop and phone both expose the recovery controls), and queues work for offline machines rather than refusing it. Server session columns no longer carry this lifecycle state.

Validation snapshots: the machine-assignment slice passed server/desktop typechecks, server suite (205 tests), desktop suite (197 tests), shared tests (39), and machine/org integration tests. After the project-session authorization slice, the full server suite passed 39 files / 209 tests. The project-aware realtime fanout slice additionally covers desktop subscription experiment, filtered reconnect cursors, workspace-artifact isolation, presence isolation, and legacy-seat removal for project participants.

### Phase 5 — implement organization/project access first

This remains required before a hosted lab pilot. The core access model has now landed; the remaining work is hardening, missing artifact coverage, and operational clarity rather than starting from zero.

Implemented baseline:

- Closed hosted bootstrap exists: the first person becomes owner of the bootstrap organization; later authenticated people are not automatically lab members.
- Organization membership classes exist: owner/admin, full member, and project-only collaborator.
- Full-member organization invitations and revocable, expiring, recipient-bound project invitations exist.
- Project collaborators receive explicit project participation without full organization membership.
- Full organization members receive implicit project access.
- Collaborators are excluded from the organization directory and legacy workspace-management surfaces.
- Sessions can link to projects, and project-linked session artifacts use centralized project-aware authorization across the major current surfaces listed in the completed foundation above.
- Removing project participation or full organization membership closes affected realtime subscriptions, removes affected active lane participation when access is lost, and expires pending approvals.
- Machine dispatch is authorized independently through machine ownership; project visibility does not grant use of someone else’s machine.

Remaining access-control work:

- Extend project-aware authorization as project conversations, specs/documents, proposals, usage records, credentials, repository metadata, issues, pull requests, and task artifacts are introduced.
- Audit remaining workspace integration/event-stream authorization as project-scoped artifacts begin appearing outside sessions.
- ~~Add explicit product warnings for machine/dispatch API keys~~ — done: the desktop integrations surfaces now describe dispatch/control/machine scopes as remote-execution credentials, warn inline when execution scopes are selected for a new key, flag execution-capable keys in the key list, and repeat the warning in the copy-the-key panel. Remaining design work: consider narrower connector-only credentials.
- Add or maintain negative tests for every new protected artifact type, including websocket subscriptions, reconnect journals, cross-organization repository metadata, service keys, and collaborator/full-member/outsider matrices.
- Decide how workspace/repository administration permissions differ from project visibility before the repository model refactor.

### Phase 6 — implement the connector/run-assignment loop

The first executable connector loop and first-class `machine_runs` records are implemented for the current single-repo/session model. The remaining work is recovery, scheduling, capability quality, and preparation for task/multi-repo assignments.

Implemented baseline:

- Desktop connectors register, heartbeat, advertise connector version, repositories/checkouts, configured harnesses, and slot capacity.
- Server-side machine runs carry instructions, harness/model, attempt count, claim state, connector process id, active lease heartbeat, cancellation state, end reason, and errors.
- Queued work is atomically claimed by the owning connector; start/failure/cancellation are reported back.
- Instruction-free machine assignments can materialize checkouts without pretending a harness started.
- Lane completion updates machine-run state; owner retry and cancellation are explicit.
- Desktop session detail surfaces queued/claimed/running/stalled/finished/failed/cancelled states.

Remaining connector work:

- Abandoned-claim recovery now has a safe automatic sweep: stale claimed/running leases close as `lease_expired`, free their slots, and are announced without automatic requeueing, because the old lane may still be a zombie. Explicit same-machine retry and reassignment remain the recovery action after the owner reconciles that lane. Connector-local lane reconciliation now stops local lanes whose server assignment disappears and stops old lanes before retried attempts. Duplicate connector instances now have persistent desktop identity, server-side newest-healthy-instance arbitration, claim/report identity checks, and integration coverage; superseded connectors reconcile and stop their local lanes. Crash-after-claim recovery is covered through stale claim-lease expiry, no automatic resurrection, late-report rejection, explicit retry, and connector-restart resumption. Machine-sleep recovery is covered through offline detection, run-lease expiry, same-machine retry redelivery, reassignment while asleep with no redelivery on wake, and rejection of stale reports/replies against unclaimed retry attempts. Checkout-conflict recovery is now covered across real-git checkout, connector, and server tests: executable assignments claim before materialization so crash/sleep during preparation is lease-bounded; checkout preparation failures close visibly as startup failures rather than silently holding queued capacity; attempt-scoped instruction-free materialization failure can be reported before claim without letting stale sleeping preparation appropriate a retry; live lanes are not closed by later checkout-maintenance failures; unrelated paths at reserved worktree locations are not overwritten; missing bindings fail explicitly; existing branch worktrees are reused without discarding local state; and recovery remains explicit retry/reassignment rather than automatic requeueing.
- Offline assignment policy is settled and implemented: work queues on offline machines within free slots rather than pretending execution started.
- Capability-aware machine choice DONE for current host metadata: creation/delegation/auto-choice validate advertised harness readiness, configured models, and resumable planning support; reassignment refuses incapable targets; planning lanes prefer verified resumable harnesses locally; desktop delegation/move pickers hide or disable incapable choices. Account credentials and account identifiers remain local. Remaining quality work: prove the metadata in the credentialed harness matrix and expand it only when new truthful capabilities exist.
- Make cancellation/reconnect races precise: lane process identity, cancellation acknowledgement, and checkout-conflict recovery now have regression coverage.
- Preserve the rule that account/provider credentials resolve locally on the host and never upload raw harness credentials.
- Materialize multi-repository checkout/context maps when the repository model lands.
- Distinguish local-only git credentials from explicitly provisioned relay/shared git credentials.
- Do not implement shared lab machines yet beyond preserving schema room; add explicit operator grants as a separate follow-up.

### Phase 7 — direct refactor to Workspace → Project → Task

Because current data is disposable, avoid compatibility adapters. Start this only after the minimal project access model exists so authorization is not retrofitted twice.

- Expand the minimal project records into the full project model inside workspaces.
- Rename/refactor sessions into tasks directly and attach them to projects.
- Make runs/agent sessions internal execution/resume records.
- Refactor participants, lanes, transcripts/events, comments, plans, branches, diffs, issues, PRs, usage, machine assignments, and realtime events to task/project ownership.
- Update desktop, server, web, CLI, connectors, realtime events, and tests together.
- Reset local development databases if needed before real users exist.
- Evolve Mission Control from sessions into projects/tasks.
- Use task-oriented lifecycle language throughout.
- Establish proper migration discipline before real pilot data exists.

### Phase 8 — build collaborative project planning artifacts

- Implement project conversation/chat involving people and agents.
- Implement Markdown spec/plan documents with authorship and revision history.
- Implement open questions/decisions/proposals.
- Implement agent critique/plan-generation/task-proposal actions using explicit configured agents.
- Implement human accept/reject/edit/reorder flows.
- Link accepted tasks back to the proposal/spec revision/discussion that created them.
- Implement predictable conflict behavior for concurrent editing.

### Phase 9 — design early experiment/exploration workstreams

This should be a close follow-up to the project/task planning work, not a distant reinvention.

- Experiment is a separate organization-scoped object with a stable free-form directory in the experiments repository.
- Support durable discussion and agent feedback/work before implementation tasks exist, without imposing note, question, decision, proposal, or run taxonomies.
- Let agents edit and run files in the real experiments-repository checkout through ordinary machine/harness machinery.
- Require owner approval before someone else's agent and machine are borrowed.
- Define collaborator invitation UX as a follow-up; backend participation is explicit.
- Design any promotion/graduation flow only after free-form usage demonstrates what evidence and handoff shape are useful.

### Phase 10 — build the multi-repo foundation and observability

- Introduce first-class organization-level Repository rows, reusing existing remote normalization behavior.
- Add the many-to-many workspace/repository join table; one repo may belong to many workspaces.
- Move repo URL/default branch/git credentials/bindings toward per-repository records.
- Extend connector machine registration into repository-aware scheduling; advertise per-machine owner, personal/shared scope, harness capabilities, repositories/checkouts, and online state. Require the write repo and needed context repos, or produce precise missing-repo/offline-machine errors.
- Replace desktop one-workspace/one-path bindings with workspace/repository/path bindings.
- Repo-qualify file paths in new APIs.
- Implement context repositories vs write target selection and execution repo maps.
- Treat read-many/write-one as guidance, while recording actual repository/file/branch/PR activity.
- Implement post-run diff/change detection and intended-scope deviation reporting.
- Update git relay routes/credentials to be repository-scoped rather than workspace-scoped.
- Update desktop multi-root/repository switching, cross-repo search, Git state, task checkout metadata, and activity display.

### Target settings navigation

Possible target navigation:

```text
AI and agents
  Agents             — runnable harnesses, accounts, defaults
  Model providers    — keys/endpoints used by built-in/custom provider flows
  Model catalog      — available provider models and benchmarks
  Agent tools        — skills, MCP, plugins

Work
  Workspaces
  Projects
  People & teammates

Application
  General / Editor / Terminal / Keyboard

Account
  Account / Organization / Privacy
```

Billing should not appear in this distribution. Organization is meaningful in the hosted lab deployment and can appear in account/admin settings. This is a target end state; near-term phases should still simplify Agents/Model providers/Model catalog immediately rather than waiting for the project migration.

### Cross-cutting verification requirements

Every architecture phase should include:

- server API and authorization tests, especially full-member versus collaborator access;
- fresh-install schema creation tests now, and upgrade migration tests before real pilot data exists;
- desktop tests for bindings, checkout resolution, join/start behavior, and visible failure states;
- runner tests for context isolation, missing repositories, and activity/diff reporting;
- external harness tests using the fake ACP harness plus a credentialed smoke matrix for each supported harness before claiming broad support: startup, permission mediation, model selection, lane events, spend reporting where available, stop behavior, failure visibility, and checkout integration;
- connector/machine tests for registration, heartbeat, capability advertisement, owner-only dispatch, first-class assignment claiming, offline queued/failed behavior, cancellation/reconnect recovery, and no raw harness credential upload;
- tests that swarm creation UI/entry points and runtime orchestration are gone while direct teammate/lane execution remains intact;
- migration tests that distinguish acceptable pre-pilot destructive resets from the preservation-oriented migration discipline required once real lab users create data;
- typecheck, unit tests, relevant integration tests, production build, and formatting before merge.

### Rollout gates

1. **Gate A — immediate correctness:** billing entry points/readiness, explicit agent setup, honest add-agent semantics, and swarm removal can ship without project/multi-repo claims.
2. **Gate B — hosted access control and execution:** sign-in, full-member/collaborator distinction, project invitations, centralized authorization, owner-only personal-machine dispatch, first-class connector assignments, heartbeat/offline behavior, API-key scope clarity, negative authorization tests, and at least one successful credentialed external-harness smoke run are required before any hosted lab pilot.
3. **Gate C — project/task refactor:** projects/tasks replace session vocabulary in the primary UI; project chat/spec/tasks work; existing disposable local data may be reset.
4. **Gate D — multi-repo technical preview:** many-to-many workspace repositories, repo-qualified artifacts, repository-aware machine scheduling, and activity/diff observability work. Read-many/write-one remains guidance.
5. **Gate E — broader availability:** multi-repo UX, collaborator workflows, machine administration, audit/history, and operational migration discipline are reliable enough for real ongoing use.

If a gate is not met, the corresponding UI/deployment claim must not ship.

## Accuracy, completeness, and code-health review — current branch

This review reflects the branch after the project-session authorization and machine-run refactor slices. It is a status/risk assessment, not a claim that the hosted pilot is ready.

### What is accurate and substantially complete

1. **Explicit execution configuration is real.** Fresh installs do not silently assume Claude/Codex/Kovan; execution choices are host-scoped harness/model/account bindings. This is a correctness improvement, not just a settings-label change.
2. **The conflicting swarm control plane is gone from runtime code.** Runtime orchestration, persistence, APIs, launch UI, push/activity contracts, shared read models, and obsolete mobile store capture assets were removed. Remaining swarm references are historical migrations/snapshots or historical documentation, not active server orchestration.
3. **Direct AI teammates survived the removal intentionally.** Personas, mentions, direct lane delegation, spend reporting, subagents, and learnings are separate product mechanisms and should not be deleted as “leftover swarm code.”
4. **Organization/project authorization now has a real foundation.** Closed bootstrap, membership classes, recipient-bound invitations, collaborator restriction, project-linked sessions, centralized project-aware checks, revocation effects, and broad negative tests exist.
5. **Machine execution has a real first-pass lifecycle.** Machines are owner-scoped; machine runs are first-class records; connectors register/heartbeat/claim/start/report/lease; owners can retry or cancel. This is much healthier than implicit session columns or workspace-wide machine access.
6. **The validation base is meaningful.** The server suite covers positive collaborator access and negative legacy-member/outsider access across major project-linked session surfaces. Desktop connector tests cover assignment preparation, execution choice, retry behavior, and cancellation reporting.

### Important accuracy caveats

1. **Project isolation is not the final artifact model.** Projects now own durable tasks, plan documents, conversations, decomposition, ownership, and dependencies. Repository metadata, credentials, issues, pull requests, usage accounting, and broad workspace artifacts still need deliberate centralized authorization as they are reshaped.
2. **Workspace-wide realtime delivery is a bridge, not the final organization feed.** Project-linked session events now fan out per authorized recipient and reconnect journals use the same fresh checks. However, unlinked legacy workspace artifacts still require legacy workspace membership; full organization members who lack a legacy workspace seat do not receive those unrelated artifacts. This is deliberate isolation during the transition, but workspace/organization-level activity semantics still need a final project-centric design.
3. **Machine completion is execution completion, not verified task success.** `turn_end` can mark a machine run ended; it does not prove tests passed, intent was satisfied, or the correct repository scope was respected.
4. **Machine execution is task-centric but not yet multi-repo-aware.** `machine_runs` are one-per-task execution assignments with attempts folded into the same row. Multi-repo execution will require repo-qualified payloads and perhaps separating assignment attempts/history more explicitly.
5. **Recovery is safer but still narrow.** Owners can retry on the same machine, cancel work, and reassign stalled/failed/queued work to another of their machines. Offline machines accept queued work instead of refusing it, and `auto` falls back to the least-loaded offline machine when nothing online is free. An automatic sweep now closes stale claimed/running leases as `lease_expired` and frees their slots without resurrecting possibly-zombie work. Machine choice is capability-aware for advertised harness/model/resume support. Connector-local lane reconciliation now stops revoked/retried local lanes. Duplicate-connector identity/arbitration, crash-after-claim recovery, machine-sleep recovery, and checkout-conflict recovery have integration coverage.
6. **Shared/team machine execution is absent.** Personal machines are deliberately owner-only. Product copy or demo flows that imply a teammate’s machine can run another person’s work are inaccurate until shared-machine grants exist.
7. **External harness breadth is unproven operationally.** Fake ACP tests and integration architecture are valuable, but they are not evidence of a successful credentialed Devin/Claude/Codex/Antigravity run. Approval mediation, model selection, spend reporting, stop behavior, and error visibility remain harness-specific verification items.
8. **Managed billing is now deleted end to end.** Normal desktop billing UX, server payment/managed-usage schema, services, routes, tests, terminal managed-provider fallback, website payment surfaces, and stale translation/copy are gone. Informational provider-reported usage remains observability, not a payment product.

### Code-health findings

- **Security/product risk (partly mitigated):** machine/dispatch API keys are owner-scoped remote-execution credentials. The implementation correctly ties them to their creator, and the desktop key-management UI now makes that power explicit (scope descriptions, creation-time warnings, key-list flags). Remaining: consider narrower connector-only credentials so a machine connector does not need a key with broad workspace authority.
- **High-priority correctness risk:** repository and credential authorization are still workspace-era concepts. Git relay/repository metadata need repository-scoped authorization and cross-organization negative tests during the repository refactor.
- **Medium-priority consistency risk:** organization/project access now coexists with legacy workspace membership. This is a deliberate bridge, but every new route should use centralized project-aware authorization rather than copying legacy workspace checks.
- **Medium-priority connector risk:** connector-local process identity now prevents an old zombie lane from completing a newer attempt, and cancellation acknowledgement is covered. Duplicate-connector, crash-after-claim, machine-sleep, and checkout-conflict behavior are now covered.
- **Store-asset gap:** obsolete swarm screenshot/video/demo assets were removed. Fresh direct-agent/machine-run screenshots and a review video still must be captured before mobile store submission.
- **Low-priority structural debt:** core harness descriptor knowledge is now centralized in `@kovan/shared`; dynamic catalog response parsers and process orchestration remain near the desktop runners. Keep extending the descriptors as harness behavior is verified.
- **Documentation health:** `docs/FEATURES.md` and `docs/HARNESS-INTEGRATION-PLAN.md` are historical/stale in important ways and are now labelled accordingly. Treat this plan plus the code/tests as the current source of truth.

### Completeness assessment against the hosted-lab goal

The branch is **not yet ready** for a real hosted lab pilot. The largest blockers, in order, are:

1. connector credential narrowing (execution-scope UI warnings are done);
2. connector-local lane reconciliation plus checkout integration coverage (duplicate-connector, crash-after-claim, and machine-sleep coverage are done);
3. repository-scoped credential and metadata authorization;
4. real credentialed external-harness smoke verification.

The progress so far is coherent: the highest-risk architectural conflicts were removed before adding polish. The main danger now would be overstating completeness—especially around harness support, machine recovery, and project isolation.

### Focused review after the free-form experiment simplification

The simplification is directionally healthy: the schema and product surface are much smaller, the imposed artifact workflow is really gone rather than hidden, migration validation is executable, and the server/mobile/desktop suites are green. The review also found several important correctness gaps. Treat these as current-state findings, not as reasons to reintroduce the removed structure.

**Hardening progress since this review:** new experiment execution uses a schema-marked non-default internal project rather than the legacy default-project surface. Direct experiment execution tasks are readable only by the machine credential or machine-owner identity actively assigned to execute them (the owner identity is necessary because the desktop lane streams under the signed-in person, not the machine API key); project lists, workspace task lists, activity, approvals, workspace events, push routing, comment mentions, and project surfaces hide or suppress experiment-linked execution artifacts. Regression coverage proves participants, collaborators, workspace members, and unrelated read-only workspace credentials cannot read the execution task while the assigned machine identity can. Mention dispatch failure now posts a visible failure notice into the experiment conversation. Agent discovery is organization-wide rather than experiments-workspace-local, full organization members can discover organization workspaces/repositories for desktop connector advertisement without legacy workspace seats, foreign-agent owners have a cross-experiment approval inbox in the backend and mobile home, experiment screens reload their own resources after realtime reconnects, pending request deduplication is keyed by scope/agent/status with database-backed pending uniqueness, concurrent mentions are serialized as FIFO machine-run queue entries rather than overwriting an active run, and experiment homes now expose safe execution metadata (agent state, queue depth, machine, latest failure, and latest publication outcome) without opening the contained execution task, link directly to hosted branch inspection/compare-merge views where the repository host format is understood, and allow experiment managers to stop a continuous agent execution (clearing unstarted queued mentions) through an experiment-scoped control that does not expose the containment task. Desktop now has a minimal organization-scoped experiments page with list/create, conversation, repository links, execution metadata/control, and the same borrowed-agent approval/lending inbox; desktop and mobile consent copy now state that approval is per request, that the agent can use experiment context on the owner's machine, and that active lending can be stopped. These are partial fixes, not closure of the whole review: existing pre-hardening execution rows are not migrated out of default projects, experiment output publication is implemented at the branch level while browse/merge/cleanup UX and credentialed end-to-end proof remain open, execution observability/control for participants is intentionally minimal, and owner approval semantics for borrowed agents remain underspecified.

#### High-priority correctness and security findings

1. **Experiment execution containment violated experiment isolation; new execution is now contained.** The original defect was that experiment agent work lived in the experiments workspace's default project, which doubled as the legacy workspace surface. New execution now uses a schema-marked internal system project, direct task visibility is limited to the actively assigned machine credential or machine-owner execution identity, and task/activity/approval/project/realtime/push/comment surfaces hide or suppress experiment-linked execution artifacts. Remaining caveats: pre-hardening rows are not migrated, the strict containment means participants do not yet have a first-class execution observability/control surface, and any future experiment-linked surface must preserve this boundary explicitly.
2. **Agent and repository availability were coupled to legacy workspace membership; the first decoupling is implemented.** Experiment mentions now discover unarchived AI teammates across the organization's workspaces rather than only in the experiments workspace. Full organization members also see organization workspaces as viewers in workspace/repository discovery, so the signed-in desktop connector can advertise a local experiments-repository checkout even without a legacy workspace seat, and organization machine registration already accepts the signed-in human connector. Remaining caveats: this deliberately exposes workspace/repository metadata to full organization members as part of the organization-scoped model; collaborator/machine-key paths need separate scrutiny; and no credentialed end-to-end desktop run yet proves production repository advertisement and execution.
3. **Mention dispatch failure was silent to users; the first fix is now implemented.** Posting a mention still returns before dispatch, but dispatch failure now posts a visible conversation notice as the agent persona. The remaining semantic question is whether that attribution is ideal or whether experiments need a system-message kind. The original failure mode was: `dispatchOne` catches missing repositories, missing machines, capability failures, session creation failures, and other errors and only logs them server-side. The conversation can therefore appear to ignore an agent with no honest local error or conversation notice. This is especially misleading because the new repository-machine requirement makes dispatch failure more likely.
4. **The branch/worktree execution model could strand experiment output; deterministic branch publication is now implemented.** Agent work still uses `experiment/<directory>` branches for isolation. At the end of every experiment lane turn, the desktop now captures committed and uncommitted output as git objects, fetches the stable experiment branch, merges concurrent output without force-pushing, pushes the result, and emits the publication outcome before the turn-end event that closes the machine run. Merge conflicts, missing remotes, credential failures, and push failures are reported in the experiment conversation whether the server-side lane capture or the connector fallback posts the reply. Agent instructions and the mobile experiment home now name the branch and explain this contract. Regression coverage proves uncommitted-output capture, multi-machine clean merging, conflict refusal without overwriting the remote, per-turn publication ordering, restart-tolerant server warning capture, and connector fallback warning delivery. Remaining caveats: output is still only on `experiment/<directory>` rather than automatically merged into the default branch; there is no browse/merge/conflict-resolution/cleanup UX; a connector crash before the end-of-turn publish can still leave that final increment local; and no credentialed end-to-end run yet proves the whole path in production.
5. **Foreign-agent approval was inconsistent for owners without experiment access; the owner inbox is now implemented.** Owners can discover pending requests through `GET /api/me/experiment-agent-requests` without experiment access, see the organization, experiment title, agent, requester, and mentioning message as approval context, answer the request, and see it disappear from the inbox. Mobile surfaces those requests on the home screen, and desktop surfaces them in the experiments page. Approval copy now says the request is per-mention, the borrowed agent can use experiment context and work in the experiment directory on the owner's machine, the owner does not gain experiment access, and active lending can be stopped. Remaining caveats: the consent boundary still deserves design scrutiny, especially how much experiment context may be exposed to the owner's machine/harness after approval, and the owner inbox still lacks richer context controls beyond the mentioning message. Experiment managers now have a stop control, and machine owners have a mobile lent-execution inbox showing active experiment work on their machines with a stop-lending control even when they cannot read the experiment.
6. **Experiment realtime resync was missing in mobile; reconnect reload is now implemented.** Experiment list/home screens now use a shared reconnect hook that reloads their screen-owned REST resources after the socket transitions through offline back to online. The owner inbox also reloads on connection changes. This compensates for live-only invalidations; it is not a replay journal, so the same reconnect discipline must be applied to every future experiment surface.
7. **Mention execution did not compose correctly with an active run; explicit FIFO queueing is now implemented.** The first mention starts a machine run. Mentions that arrive while that continuous presence already has an open run are inserted into `machine_run_queue` in order, bound to the same machine, and are never written over the active run's instructions. Successful reply/failure close paths promote the oldest queued mention into the next run immediately, with machine heartbeats as a lazy backstop after restart or a close/promotion race. Cancelling or ending the continuous presence clears unstarted mentions; lease expiry also discards them and explains why, because the lost lane may still exist and automatically starting the next mention could create concurrent execution. The connector's exact-once instruction steering remains as protection for genuine instruction changes/retries, but mention correctness no longer depends on replacement steering. Regression coverage proves FIFO order, queue promotion across explicit replies, cancellation clearing, and project/experiment dispatch integration. Remaining caveats: queue depth is visible in experiment execution metadata but queue position is not, queued instructions are a context snapshot from mention time (the continuous lane's own memory carries intervening execution context), there is no mid-turn conversational steering product semantic, and crash/duplicate-delivery guarantees remain at-least-once rather than magical exactly-once execution.

#### Correctness defects and validation gaps

- **Pending-agent-request deduplication was ineffective and is now fixed.** The original project lookup included the immutable `messageId`, so later messages mentioning the same pending agent always created another request; experiment deduplication was logically correct but still race-prone under concurrent fire-and-forget dispatch. Project and experiment requests now dedupe by scope, agent, and pending status, backed by partial unique indexes and conflict-tolerant inserts, with regression coverage.
- **Non-credentialed connector-loop proof now exists; credentialed harness proof remains open.** A real-git desktop regression wires the machine connector to real session checkout materialization, then uses a fake in-process harness lane to write notes/scripts inside the free-form experiment directory, execute a script there, capture uncommitted output, publish the stable experiment branch, and expose the files through the remote branch before the connector posts the fallback reply. It also covers repository advertisement, checkout-path reporting, claim/start ordering, and clean lane state. This proves the connector-side experiment loop without external accounts. It intentionally does not prove a real model/harness, credentialed external-harness behavior, or production hosted operation.
- **The migration is intentionally destructive.** Core identity, participation, conversation, agent requests, and task links are preserved, but the structured note/question/decision/proposal tables, scratch-run artifacts, file-sync state, and graduation metadata are dropped. That is acceptable only while pre-pilot data is disposable; it must not be treated as a preservation-oriented migration pattern for real lab data.
- **Existing experiment planning tasks are not backfilled onto experiment branches.** The branch behavior applies when a planning presence is created. Because current data is disposable this is not a launch blocker, but preserving real data later would require an explicit data migration or reconciliation decision.

#### Completeness and product gaps

1. Desktop experiment UI is now minimal but present: an organization-scoped experiments page supports list/create, home, conversation compose, repository inspection links, execution metadata/stop controls, and borrowed-agent approvals/lending. It still lacks participant invitation UX, mention picking, deep links, local checkout/branch file browsing, and richer output inspection.
2. Participant management is backend-only and user-id-based. There is no invitation/search UX, so adding an external collaborator to an experiment is not practically usable by end users.
3. There is no agent mention picker or discoverability in the experiment composer; people must know exact teammate names.
4. Conversation loading is capped at the latest 100 messages with no pagination/backfill UI.
5. The experiment home now names the stable experiment branch, shows safe execution/publication metadata, and links to hosted branch inspection/compare-merge views for GitHub-shaped remotes. It still does not itself show whether the directory exists, what files changed, whether the branch is ahead/unmerged/conflicted, or provide in-product merge/conflict-resolution/cleanup. Some repository visibility is still necessary even if the directory itself remains free-form.
6. Repository setup is still a bridge. Organization admins can only choose an existing repository-backed workspace; mobile candidates are further limited to workspaces visible on that phone. There is no dedicated organization experiments-repository creation/provisioning flow before Slice 6.

#### Code-health observations

- The experiment implementation is commendably small compared with the removed workflow system, and deleting the scratch-run connector/protocol paths reduced real maintenance surface.
- `experiments/routes.ts` now duplicates much of the project mention-dispatch shape with experiment-specific differences. That is acceptable as a short-lived probe, but it is already drifting (repository requirements, branch behavior, free-form instructions). Mention queueing/serialization is now shared machinery, but the surrounding dispatch construction remains duplicated. Once the remaining authorization and execution semantics settle, the rest should be extracted or the duplication will become a persistent inconsistency source.
- The authorization model is clean at the direct experiment boundary but incomplete at the execution boundary. This is the main architectural correctness lesson: every new organization-scoped object needs its containment artifacts included in the threat/access model, not just its own routes.
- The test suite has good negative coverage for direct experiment access and now covers experiment-linked project/task/realtime containment, dispatch failure visibility, request deduplication, reconnect behavior, active-run connector steering, and branch publication mechanics. It now includes a real-git non-credentialed connector-loop test covering repository advertisement, checkout materialization, free-form file writes, script execution, publication, and reply ordering. It still needs credentialed external-harness execution coverage and production hosted smoke proof.

#### Implication for ordering

Do not interpret Slice 5 as pilot-ready merely because the simplified model is implemented and tests pass. Before relying on experiments with real lab content, the containment authorization leak, silent dispatch failure, and output-visibility/branch question need explicit decisions or fixes. Slice 6 should proceed, but repository modeling must also break the legacy workspace coupling in agent discovery, desktop repository advertisement, and organization machine registration rather than only renaming workspace repository metadata.

## Acceptance criteria

### Billing removal

- No normal desktop or web screen offers cards, invoices, payment allowances, team billing, or Kovan markup.
- A fresh install can configure agents without seeing billing setup as a required or suggested path.
- Usage/cost displays, if present, are explicitly informational and provider-reported.

### Agent setup

- A fresh install starts with no configured agents and no hidden default order.
- The user cannot mark an unconfigured agent as ready.
- The first-run wizard can configure Devin end-to-end.
- The built-in Kovan agent can be configured through OpenRouter/custom providers as an optional first-class harness.
- The composer and work join/start flows use the same visible host-scoped agent configuration.
- Every unavailable choice has a plain-language reason and one-click remediation.

### AI teammates

- A teammate cannot be marked executable with an arbitrary invalid model or missing runtime path.
- The UI distinguishes planning participation from delegated execution.
- The UI explains that teammates are reusable personas and tasks/lanes are where delegated work runs.
- Delegating a teammate either produces a live lane or a visible actionable error.
- Devin-backed execution is represented consistently, not silently forced to Kovan/Claude.
- AI teammates are not unconditional whole-workspace editors or organization members.

### Organization and access

- Sign-in is required for hosted product use.
- Authentication alone does not create organization membership or project access.
- Full organization members can access every project.
- Collaborators can access only explicitly invited projects.
- Collaborators cannot enumerate the whole organization merely by being invited to one project.
- Project invitation does not create full organization membership.
- Invitations are expiring/revocable/audited.
- Any full member can create a workspace/project and connect repositories using credentials/integrations they are authorized to use; project creators can invite collaborators to their projects, and admins can invite collaborators to any project.
- People can register/manage their own host machines and agent configurations without being organization admins.
- Personal machines default to owner-only dispatch; shared machines require explicit operator/admin permission.
- Project visibility never by itself grants remote execution on another person’s machine.
- Machine/dispatch API keys and connector credentials make their execution scope understandable; a key created by a person must not obscure that it may authorize work on that person’s machine.
- A connector assignment carries enough repository/harness/task context to execute independently; active session ids alone are not treated as executable assignments.
- Collaborators can see only workspace/repository metadata necessary for invited projects, not unrelated workspace infrastructure.
- Authorization is enforced server-side and covered by negative tests.

### Workspace, project, and task model

- A user can understand that a workspace is a working environment containing repositories, not necessarily a conceptual project.
- One repository can belong to multiple workspaces.
- A project can exist before implementation tasks and supports discussion/spec/planning.
- An experiment can exist before implementation work and supports discussion plus agent feedback/file/script/run help in a free-form experiments-repository directory.
- No promotion/graduation workflow is imposed until free-form usage proves what evidence and handoff shape are actually useful.
- Project chat, Markdown plan/spec revisions, decisions, and accepted tasks remain linked, durable, and reviewable; they do not silently expire with raw execution logs.
- Agents can critique plans and propose tasks without being incorrectly represented as ready autonomous executors.
- The primary work object is presented as a task, not as a confusing long-lived “session”.
- Task lifecycle actions do not conflate stopping agents, leaving participation, completing work, deleting history, and removing local checkouts.
- Context repositories and the intended write repository are visibly distinct.
- Initial execution recommends read-many/write-one while representing repository collections so future multi-write support is possible.
- Multiple agents can work independently on separate tasks/lanes without sharing full contexts.
- No Kovan-managed swarm creation/orchestration UI is exposed.

### Observability and write scope

- The UI states which repositories an agent is intended to read and which one it is intended to write before execution starts.
- Kovan records host/machine, agent configuration, run/session id, supplied context revisions, and intended write target.
- After execution, Kovan shows actual file/repository/branch/commit/PR changes where detectable.
- Writes outside the intended target are shown as deviations when detectable.
- If the harness cannot provide enough information, the UI says write scope is unverified rather than implying compliance.
- Missing context repositories produce explicit user choices rather than silent reduced-context execution.

## Open questions

### Decide before implementation details settle

1. What exact organization roles are needed beyond owner/admin, full member, and guest/collaborator?
2. Can every full member edit/join every project by default, or only view and then explicitly join? The current recommendation is the simpler former behavior for a trusted lab.
3. Should project participants other than the project owner/creator and organization admins be allowed to invite collaborators? The initial recommendation is no unless they are given an owner-like project role.
4. What project roles do collaborators need initially: viewer/commenter/editor, or a simpler participant/owner split?
5. Can project ownership be shared or transferred after the creator leaves a project?
6. Should project Markdown editing start with simple revision/conflict detection, or is real-time collaborative editing important enough to justify more complexity early?

### Resolve during implementation design

7. Do users need visibility into multiple internal runs/attempts on a task, or is one continuous task room sufficient?
8. What activity/write information can each harness reliably provide: structured file edits, terminal commands, git diff only, or nothing dependable?
9. Do we need to import/attach externally started harness sessions, or is observing Kovan-launched runs sufficient initially?
10. When is a parent task with linked repo-specific child tasks insufficient, justifying direct multi-write task execution?
11. Beyond owner-only personal machines, how should shared lab machines, machine-sharing grants, and unattended-machine dispatch policies be modeled?
12. Should machine/dispatch API keys remain broad owner credentials, or should connectors use narrower machine-scoped credentials minted/revoked separately?
13. How should repository credentials be represented when one repository belongs to multiple workspaces with different projects, especially when some credentials are local-only and others are relay/shared?
14. What free-form experiment usage emerges first, and does it justify any lightweight structure or promotion flow?
15. How much repository/run visibility should the experiment home expose without turning the directory into a rigid artifact system?
16. How long should experiment conversation and repository history live, and should retention differ before an idea becomes implementation work?

### Deferred product/platform questions

17. Should informational cost tracking remain prominent, or be de-emphasized behind an optional Usage page?
18. Billing code was deleted outright rather than preserved behind a feature flag, because this distribution explicitly has no commercial hosted-model requirement and no valuable billing data. Reintroducing payments would be a future product decision requiring new implementation, not reactivation of the removed ledger.
19. When, if ever, should Kovan-managed swarm orchestration be reconsidered? There is no current reason to revisit it; independent task lanes and project decomposition are the intended replacement.
20. Will private projects hidden from full organization members ever be needed, or is the initial trusted-lab visibility rule sufficient?

## Recommended implementation order from the current state

The original first correctness slice is no longer hypothetical: explicit agent setup, billing-UX removal, honest teammate/delegation semantics, swarm removal, and personal-machine ownership foundations are committed. Do not restart those slices. The next work should proceed in this order:

### Slice 1 — harden organization/project access control

The initial organization membership, project participation, invitation, desktop management surfaces, and the core project-linked session authorization boundary are implemented. Negative tests now cover collaborator versus full-member/legacy-workspace access across major session collaboration surfaces and websocket fanout. Machine dispatch remains independently owner-authorized.

Finish the broader authorization boundary before expanding UI:

1. Project-scope or explicitly exclude future specs/conversations, usage records, credentials, and repository metadata; do not let them bypass project isolation. Project-linked memory entries are already filtered, but the long-term project memory model is still undecided.
2. Add negative tests for remaining artifact types as they appear, especially future project artifacts. (Cross-organization repository/credential isolation is now covered: foreign users and valid foreign machine keys cannot read workspace or repository metadata, probe workspaces by repo remote, read or set git access tokens, or clone/push through the relay.)
3. Keep machine dispatch authorization independent from project visibility.
4. Design the final project-centric workspace/organization activity feed rather than treating the current legacy/project bridge as the end state.

### Slice 2 — harden first-class connector assignments

First-class `machine_runs` records, atomic claiming, connector execution, lease heartbeats, cancellation, owner retry, and truthful harness/model resolution now exist. Harden the loop before building more UI around it:

1. Finish reconnect/crash recovery for abandoned claims, duplicate connectors, machine sleep, and checkout conflicts. (Explicit reassignment, offline queueing, automatic stale-lease expiry, cancellation acknowledgement, and process/run identity are done: offline machines accept queued work within free slots, `auto` falls back to the least-loaded offline machine, owners can move stalled work to another machine, stale leases close without automatic resurrection, and an old zombie lane cannot complete a newer attempt. Connector-side lane reconciliation is now implemented: when a server-side assignment disappears or is retried, the connector stops the old local lane before any new attempt. Duplicate connector identity is also implemented: desktops persist connector instance ids, the newest healthy instance wins, and superseded instances stop local lanes while stale claim/report identity is rejected. Crash-after-claim coverage now proves stale claim leases close without resurrection, late reports cannot reopen them, explicit retry creates a fresh attempt, and a restarted connector resumes a claimed run when no lane survived. Machine-sleep coverage now proves sleeping machines go offline, running leases expire, same-machine retries redeliver safely, reassigned work is not returned when the sleeper wakes, and stale reports/replies cannot appropriate an unclaimed retry. Checkout-conflict coverage now proves preparation failures become visible failed runs, executable work is claim-lease-bounded while its checkout is materialized, instruction-free materialization can fail truthfully before claim through attempt-scoped reports that reject stale retries, real-git path/binding/branch-conflict behavior does not overwrite local state, nothing automatically requeues, and explicit retry proceeds after the conflict is fixed.)
2. Capability-aware machine choice DONE for the currently advertised metadata: harness readiness, configured harness/model choices, and verified resume support now constrain automatic choice, explicit delegation, reassignment, and planning dispatch without uploading account secrets; desktop delegation and move surfaces expose/filter those choices. Remaining: prove the advertised behavior in the credentialed harness matrix before treating it as operationally authoritative.
3. Prove the loop with one built-in and one external harness.

### Slice 3 — real harness verification and billing cleanup

1. Run the credentialed harness smoke matrix and record capability differences.
2. Exact approval/permission behavior per harness INCREMENT DONE: interactive and unattended mode mappings plus the honest mediation constraints now live in the canonical `@kovan/shared` harness descriptors, and Claude Code, Codex, Antigravity, and Devin runners consume those mappings. Remaining: prove them in the credentialed smoke matrix and keep runner-specific launch details centralized as harnesses evolve.
3. Server billing/payment internals DONE: managed inference, Stripe/routes/services/tests, payment tables, terminal managed-provider fallback, account-deletion payment blockers, deploy payment configuration, desktop/web/mobile billing surfaces, and stale billing copy/translations are removed; migration `0065_remove_managed_billing.sql` intentionally drops the obsolete payment ledger because this distribution has no valuable billing data. Informational provider-reported usage records remain.
4. Stale billing translation/copy DONE. Swarm-based mobile demo/test/store assets DONE: the active mobile e2e board flow no longer accepts the removed `Swarm paused` state; the two swarm-specific obsolete YAML flows, stale screenshots, and review video were deleted rather than shipped as product documentation. Store docs now state that fresh direct-agent/machine-run screenshots and a review video must be captured before submission.
5. Harness descriptor metadata foundation DONE: canonical harness ids, display names, CLI commands, account providers, terminal sign-in commands, external-harness ordering, verified resume capability, interactive/unattended permission mappings, sign-in probe commands/parsers, account environment isolation, lane routing/payer copy, model-catalog probe commands, ACP launch-model flags, MCP injection, close behavior, and resume-method details now live in `@kovan/shared` (`HARNESSES` plus derived tables); desktop, machine capability advertisement, mobile display, account management, model probing, and lane routing consume that table instead of duplicate copies. Remaining descriptor-adjacent work: prove behavior in the credentialed smoke matrix; dynamic catalog response parsers and process orchestration remain near the desktop runners.

**Required credentialed smoke matrix — recorded, not yet run.** This environment has no `claude`, `codex`, `agy`, or `devin` binary on `PATH`, so the matrix cannot be executed here and fake ACP/unit coverage remains non-authoritative. Before hosted-pilot claims, run every external harness (Claude Code, Codex, Antigravity, Devin) through both entry points on a machine with real accounts: (a) a direct interactive desktop lane and (b) an unattended machine-assigned run. Use a small real edit prompt, then record results in `HARNESSES` and this plan. Common assertions: correct binary/account resolution; no fallback to the wrong harness; correct actual harness/model metadata; first prompt executes in the lane worktree; transcript/tool activity streams; one real file edit reaches the diff; stop/cancel is honored; failures are visibly attributed; informational usage is reported when the harness exposes it; secrets do not enter transcripts; and phone/desktop "needs you" surfaces reflect any approval request. Harness-specific assertions: Claude Code mediates interactive request-mode prompts and uses the unattended policy bridge without bypass; Codex honestly behaves as read-only in request mode because `codex exec` cannot pause mid-run; Antigravity mediates shell/network actions while file writes remain free, uses dynamic model catalog data, and resumes through ACP `resume`; Devin mediates non-whitelisted shell/network/MCP actions while file writes remain free, has no verified autonomous mode, uses `load` rather than `resume`, and loads coordination MCP through the lane-local config workaround. Any capability not proven in this matrix remains false or uncorroborated in copy.

Current priority: after Slice 4 migration discipline, finish this Slice 3 cleanup before starting Slice 5 experiment workstreams.

### Slice 4 — project/task refactor and planning artifacts

Scoped into ordered, individually committable increments (design review 2025, after realtime fanout and machine recovery landed):

**Design decisions**

1. **Evolution, not a parallel object.** The current session is already the durable-ish work object people discuss, comment on, and attach artifacts to; `machine_runs` and lanes/turns/transcripts are the execution state hanging off it. "Task" is therefore the _evolution_ of today's session — not a new object beside it. The rename is user-facing vocabulary first, then API/schema last, when everything already behaves like a task.
2. **Every task belongs to a project.** Nullable `projectId` was a bridge. A workspace gets a default project so small workspaces stay zero-friction; existing sessions migrate into it. After that, project isolation is total and the legacy-workspace authorization bridge can shrink.
3. **Project conversation is one durable stream per project to start**, not threaded forums. It reuses the session-comment/mention patterns (realtime fanout is already project-aware) but is a new table: project conversations survive tasks and must not vanish with them. Threading/proposals can layer on later as explicit decision records.
4. **Spec is one living markdown document per project to start**, versioned, editable by participants, readable by agents. Separate multi-document support is a later expansion, not a v1 requirement.
5. **Execution state stays put.** Lanes, turns, transcripts, and machine runs remain attached to the task. No separate run object yet — `machine_runs` already is one.
6. **Migration discipline before real data.** No more destructive reset migrations once any real lab data exists; migrations are tested in CI against the prior schema.

**Increments**

1. **4.1 Project home foundation** — DONE. Server: `GET /api/projects/:id/home` aggregates detail + participants + project sessions + recent activity, authorized per project. Desktop: a project page is the navigation entry point — reachable from the sidebar (sessions group under their project headers), from Settings' project list, and offering a _New session_ button that preselects the project; the new-session dialog itself has a project picker filtered to the chosen workspace.
2. **4.2 Project conversations** — DONE. Stream foundation: `project_messages` table (migration 0052), `GET`/`POST /api/projects/:id/messages` authorized per project, realtime delivery through the per-recipient project-aware workspace fanout (live + reconnect journal, collaborator/full-member positive, legacy-only negative — all tested), conversation surface with composer in the desktop project home. Phone read/post: a project screen on the phone shows the conversation live, posts through the same endpoint, workspace boards link projects in; Turkish strings included. Mention support remains as slice 4.2b — see the design-decisions subsection below.
3. **4.2b+4.3 Planning mode, plan document, and graduation** (merged slice) — COMPLETE: the versioned plan document is done — `project_plan_revisions` (migration 0053, append-only, unique project+revision), `GET`/`PUT /api/projects/:id/plan` with base-revision conflict checking (stale saves 409 honestly, the unique constraint guards the race), `project.plan` realtime fanout, editing surface in the desktop project home (rendered markdown normally, plain editor when editing), home aggregation carries the plan. graduation to implementation mode DONE — `projects.mode` (migration 0054), owner-role participants are the stakeholder list (configurable per project by managing ownership, exactly the settled design), unanimity flips the project to implementation, approvals rescindable while planning, owner can return to planning (clears approvals), audit-logged, `project.graduation` realtime fanout, graduation bar in the desktop plan section showing whose approval is missing. mention dispatch DONE — own-agent mentions dispatch planning work end-to-end server-side (migration 0055 adds `sessions.kind`; one continuous planning-kind session per project, found-or-created on first mention; machine run instructions carry the persona, current plan document, 50-message conversation window, and the mention; ordinary machine machinery executes it on the mentioner's own machines, so harness sessions persist across mentions exactly as designed; nothing dispatching for unowned/unmentioned agents — verified by test). reply path DONE end-to-end: machine runs carry `agent_user_id` attribution (migration 0056); the connector watches planning-kind runs it launched, and when the lane's turn finishes it posts the lane's last reply text to `POST /api/machine-runs/:id/reply` (machine-scoped); the server closes the run succeeded and inserts the project message authored by the agent persona (server-vouched, never retriggering dispatch — agents don't call agents), with project-filtered realtime fanout; duplicate deliveries are no-ops and stale-tail capture is prevented by requiring the lane to have been seen mid-turn. phone plan surface DONE (collapsible plan card with revision, base-revision editing, live reload, Turkish strings). cross-user mention approval requests DONE server-side: `project_agent_requests` (migration 0057); mentioning someone else's teammate creates a pending request (deduped per message+agent), the owner's `POST /api/agent-requests/:id/answer` approval dispatches on THEIR machines with the original mention text — execution is the owner vouching, never silent; requester-answers 404, re-answers 409; `project.agent-request` realtime fanout; `GET /api/projects/:id/agent-requests` shows what you must answer and what you're waiting on. Architectural bug found and fixed: `machine_runs.session_id` is unique (one-run-per-session lease model), so the continuous planning session could never receive a second dispatch — the first dispatch test passed while its second mention silently failed. Planning sessions are per-(project, agent) — the settled design: one continuous harness session per persona per project, persisting until graduation, while people share the one plan document and one conversation (`sessions.agent_user_id`, migration 0058). The execution lease is now precise rather than blanket: a partial unique index enforces at most one OPEN run per session while closed runs keep their history — dispatch steers an open run's instructions (same execution, new input) or inserts a fresh run row (new execution, own attribution/reply/lifecycle). The silent-failure hole is now test-covered: the second mention's dispatch is asserted in the database. desktop approval card DONE: the project home shows a Teammate requests section — owners see who asks to borrow which persona with Approve/Decline, requesters see what they're waiting on, realtime reloads on `project.agent-request`, Turkish translations. phone request surface DONE (project screen shows the same approve/decline cards, realtime-refreshed, Turkish). harness capability matrix DONE for resume: `MachineAgent.resume` — machines report per-harness resume support from `HARNESS_RESUME` (antigravity and devin true, everything else conservative-false until verified), the eligibility input plan-mode dispatch will read. graduation lifecycle DONE: graduating ends all active planning sessions in the project; returning to planning starts fresh ones on the next mention — continuity does not survive the transition, which is honest. superseded reply-less runs ANALYZED, mostly dissolved: per-agent sessions plus steer-in-place mean re-mentions no longer supersede anything — the open run IS the same execution. Two genuine residual gaps, both follow-up reliability work rather than slice items: (1) desktop restart mid-turn loses the pending reply capture, so that reply never posts; (2) a run that fails before replying leaves the mention silently unanswered — the mentioner gets no signal. Both want a reconciliation sweep, which belongs with the machine sweep/reconciliation work already tracked in Slice 2. THE MERGED 4.2b+4.3 SLICE IS COMPLETE; the residual reliability gaps noted here were later closed in 4.5. Known gap surfaced by tests: AI-teammate creation still requires legacy workspace membership (`authorize session.start`), so project-only collaborators cannot create teammates yet — belongs in the legacy-shrink work; agents critique it when mentioned; approval graduates the project to implementation mode. Design decisions below.
4. **4.4 Tasks require projects** — INCREMENT DONE: every workspace has a default project (migration 0058, data migration moving projectless sessions into it; created in the workspace-creation transaction for new workspaces). Projectless session creation routes into it, so new sessions always carry a `projectId` — the column stays nullable for now since old clients and internal paths may still omit it. The default project IS the legacy surface wearing project clothes: legacy workspace members keep exactly their previous access there, implemented as a bridge in `projectRole` (faithful role pass-through — viewers stay viewers; agents are their own principals since their lane identity held membership in its own right), in push team-question targeting, and in mention-notification recipient sets. Test-verified end-to-end including the legacy-collaborator bridge path. DESKTOP UX DONE: the new-session dialog no longer offers "No project" — it preselects the workspace's default project (re-picked on workspace change), and `Project.isDefault` is exposed through the shared type so clients can tell. MOBILE UX DONE: the phone's new-session sheet fetches the workspace's projects, preselects the default, and shows chips when a choice exists (hidden when only the default exists — nothing to choose). SHRINK DONE — 4.4 COMPLETE: `sessions.project_id` is now NOT NULL at the schema level (migration 0060) — every session belongs to a project, guaranteed by the database rather than convention. Both insert paths always carried one (creation routes projectless requests into the default; a workspace missing its default is now an invariant-violation error, never a null insert). The dead projectless authorization fallbacks are gone from `authorizeSession`, session listing, flow visibility, comment visibility, and mention-recipient fanout. The FK no longer pretends projects can be deleted (they're archived). What legitimately remains legacy: workspace membership itself (invite/member management), workspace-wide comments with no session, and the default-project bridge — those shrink with the workspace model itself in later slices, not here. Architectural note: semantic tests that asserted projectless-session behavior (realtime isolation, error message wording) needed updating to the new world — there is no legacy-only surface anymore.
5. **4.5 Durable task lifecycle** — INCREMENT DONE: `sessions.task_state` (migration 0061) now carries draft/ready/active/review/done/archived separately from the execution room's binary `status`; existing rows backfill honestly (execution-active work active, merged work done, ended unmerged work review). Deliberate moves are validated in shared code and exposed through `PATCH /api/tasks/:id/task-state`; completion states require the room to have ended with its final diff, ending active execution moves the task to review, merged PRs close it done, retry/reassignment of review work explicitly reopens both task and room before a connector can prompt it, and a real execution start moves draft/ready/review work back to active. Archived tasks leave workspace and project task lists. Desktop project homes expose the lifecycle control beside task rows; desktop and phone boards render the new lifecycle states. Machine reconciliation is now real instead of lease-display-only: claimed/running runs whose proof-of-life expires close failed (`lease_expired`) without automatic resurrection, because the old lane may be a zombie; owners explicitly retry or reassign after reconciling, and connector-local `processId` turn boundaries keep an old zombie lane from completing a newer attempt. The two 4.2b+4.3 reliability residuals are closed: planning replies are captured server-side from the lane's own turn events (with encrypted-transcript fallback after a server restart), the connector only re-registers its older explicit reply path as a fallback after desktop restart, conditional run closure makes duplicate delivery atomic, and planning runs that fail to start, end reply-less, or lose their machine now post visible failure notices into the project conversation instead of leaving mentions silent. Task decomposition now has an honest first surface: project plans seed unchecked checkboxes or work-breakdown bullets into an editable one-task-per-line dialog, `POST /api/projects/:id/task-drafts` validates and creates up to 20 draft tasks in one batch with audit and `project.tasks` realtime fanout, and drafts have no lane, machine, checkout, or machine run until a person makes one ready, picks it up, or delegates it. Decomposition is agent-proposed as well as manual: each draft can carry a durable detail brief and intra-batch execution dependencies; the shared validator rejects self-dependencies, duplicates, out-of-range references, and cycles, dependency edges are stored in `task_dependencies` (migration 0062), and rows plus edges commit atomically before any realtime announcement. The desktop/MCP `propose_task_breakdown` tool and dispatch-scoped API keys use that same batch endpoint. Details are operational rather than ornamental: project homes show them, create-and-start and draft/ready pickup use them as the lane's first instruction exactly once, and machine delegation prefills them as the first machine instructions. Dependencies now gate first activation: a draft/ready task cannot be picked up or delegated while a dependency is neither done nor archived; the conflict is machine-readable (`dependencies_unfinished`) and names what blocks it. Project homes label blocked work as waiting, and machine delegation plus execution-room pickup show the blockers while requiring a separate start-anyway choice before activation. This is decision-time orchestration rather than a scheduler: downstream tasks do not auto-start, and already-queued work is not re-evaluated if someone later reopens a dependency. People can make an explicit exception without deleting the dependency evidence: pickup and first machine delegation require `overrideDependencies: true`, desktop controls make the person choose _Start anyway before dependencies finish_ separately from the activation button, and `task_dependency_overridden` activity names the unfinished tasks they chose to start before. Draft review is now first-class: accepting a draft makes it ready (reopening its pickup room if it had been closed), while rejecting archives it and closes the unused room so it cannot be picked up; both decisions are explicit activity entries. Draft proposals are editable before acceptance: a person can revise title, detail, dependency edges, and the suggested owner through `PATCH /api/tasks/:id/task-draft`; edits stay inside the same project, replace edges atomically, serialize dependency-graph changes per project, and reject self-dependencies, duplicates, cross-project references, and cycles, so removing or changing a dependency is the honest human reorder/unblock path. Draft ownership is explicit too: `sessions.owner_id` (migration 0063) names the accountable person, decomposition batches can suggest owners, and the server accepts only human users who can currently pick up work in that project (full organization members, explicit participants, or legacy default-project editors/owners). Ownership is accountability metadata only: it never grants project access, machine access, or execution authority. After acceptance, editors can reassign that accountability or leave it open through `PATCH /api/tasks/:id/task-owner`; the update is conditional so concurrent reassignments conflict honestly, and the activity feed records who accountability moved from and to. Draft ownership remains editable only as part of the reviewable proposal, and archived tasks cannot be reassigned. Draft proposals can also be merged before acceptance: `POST /api/tasks/:id/task-draft/merge` collapses same-project draft tasks into one surviving draft, treats the submitted title/detail/owner as the reviewed combined proposal, unions outside dependencies, rewrites work waiting on absorbed drafts to wait on the survivor, rejects merge-induced dependency cycles, archives absorbed drafts without creating execution resources, and records `task_proposals_merged` activity. Agent decomposition now makes dependency scheduling explicit rather than implicit: every proposed task must carry an `after` array, with `[]` meaning “can start independently”; the MCP schema requires it, the desktop tool rejects omitted ordering before anything is created, and the server schema refuses batches that leave the decision implicit. Manual one-line draft creation posts explicitly independent rows that people can reorder while editing.
6. **4.6 Session demotion** — COMPLETE: the primary desktop creation, board, project-home and empty-state vocabulary now presents shared work as tasks rather than sessions. The creation dialog is explicitly a task dialog with two honest paths: _Create task_ creates a machineless `ready` task and returns to its project home for later pickup; _Create and start_ keeps the previous immediate execution path. Regressions cover direct ready creation with no lane, machine, or machine run, plus the desktop client posting `taskState: ready` and returning to the project home. Machine delegation is now a first-class project action for machineless draft/ready tasks: `POST /api/tasks/:id/machine-delegate` assigns the first instructions to one of the caller's machines, creates the first machine run, and activates the task as the explicit execution decision; the desktop project home exposes a Delegate dialog with machine choice/capacity and first instructions. Deliberate draft/ready → active relabeling is now rejected server-side and hidden in the lifecycle control, so activation happens only through real pickup or delegation. Phone vocabulary now presents the work as tasks too; server user-facing errors, activity-feed entries, email copy, shared role/notification wording, and push copy use task language as well, with the Turkish catalogs updated. Phone creation creates machineless work as `ready` and only says _Create and start_ when first instructions really start execution, machine-capacity refusals are machine-readable (`machine_unavailable`) so only that case falls back to desktop pickup, and the no-session-vocabulary regression is enforced in the mobile catalog tests. Desktop execution-room vocabulary is now demoted too: navigation, board/history empty states, the room header/rail, join/end/delete flows, checkout and sync copy, comments, people/team copy, onboarding, settings/privacy/webhook text, and user-facing main-process errors use task language; the desktop Turkish catalog is updated and an AST regression test keeps user-facing renderer strings and the catalog free of session vocabulary while deliberately preserving only genuine harness-protocol names and internal execution-room implementation details. Desktop project homes now give drafts explicit Accept/Reject review actions rather than hiding the decision in lifecycle plumbing: accept moves draft → ready and reject archives the proposal after confirmation, with Turkish copy. Drafts also have an Edit action for revising the title, detail, dependency checkboxes, and suggested owner before acceptance, with Turkish copy and server-side graph/owner validation. The `propose_task_breakdown` desktop/MCP tool can suggest owners by exact participant, organization-member, or eligible workspace-member name, resolves them to user ids before creation, and refuses unknown names rather than silently dropping accountability. Desktop project homes also expose owner reassignment for accepted tasks: the dialog chooses among people currently eligible to pick up project work, makes clear that ownership neither starts execution nor grants machine access, and records the change in task activity. Pickup and first machine delegation are now dependency-aware: unfinished dependencies produce a machine-readable server conflict, while desktop project and execution-room surfaces show what the task is waiting on. When dependencies are unfinished, activation requires an explicit override checkbox, and the server requires the matching `overrideDependencies` flag rather than trusting the client. Desktop project homes also expose draft merging: a person chooses other drafts to absorb, reviews the combined title/detail/owner, sees the combined outside dependencies, and the survivor remains a draft rather than starting execution. Agent-proposed decomposition now requires explicit implementation ordering through `after` on every task, so independence is a deliberate empty array rather than an omitted field. The final API/schema cutover is now DONE: REST work endpoints are `/api/workspaces/:id/tasks` and `/api/tasks/:id`, responses carry `task`/`tasks` (including project-home aggregation), realtime work messages are `task`, `task.snapshot`, `task.deleted`, and `task.changes`, client subscriptions are `task.subscribe`/`task.unsubscribe`, shared schemas/types are `Task`/`StartTaskSchema`/`JoinTaskSchema`/`EndTaskSchema`/`TaskApproval`/`TaskChanges`, workspace actions/events use `task.*`, and machine runs carry `taskId`. The durable stored schema is cut over as the same rows rather than compatibility copies in migration 0064 (`sessions` → `tasks`, dependent session tables/columns → task names). There are deliberately no backward-compatible REST/realtime aliases, dual writes, or session-response adapters; regression coverage asserts that old `/api/workspaces/:id/sessions` creation is absent and that new responses do not carry session keys. Harness protocol names such as ACP `session/*` and authentication/browser/Stripe sessions remain unchanged because they are genuinely sessions. NOT a rename: sessions recede behind tasks in every user-facing surface (they become the management/monitoring window into persistent harness sessions).
7. **4.7 Migration discipline** — DONE: migration correctness is now executable before hosted/real data. Journal timestamps strictly increase again (the manual 0056+ timestamps no longer hide behind 0055’s high-watermark), the missing current-schema `0064_snapshot.json` exists so future `drizzle-kit generate` diffs start from the real task schema, startup normalizes migration metadata timestamps by exact SQL hash before deciding what to apply, and regression coverage proves already-applied migrations are not re-applied after timestamp repair. `db:check` validates journal ordering/contiguity, journal-SQL pairing, required snapshots, reset-style destructive SQL in future migrations, and schema-to-snapshot drift in a throwaway copy; CI runs it before formatting/lint/build/typecheck/test. Destructive resets remain forbidden once real data exists; current disposable dev data still does not justify compatibility adapters.
8. **4.8 Proposals/decisions** — explicit decision records in project conversations, only if the plain stream proves insufficient.

#### Design decisions for 4.2b+4.3 (made in the review thread)

- **Projects have planning and implementing phases, and critique/planning IS a session — there is no separate advisory-dispatch infrastructure.** A critique happens with the project's repository available, in a planning-kind session/lane on the machine model that already exists. No server-side model calls, no checkout-free machine tasks.
- **A session is a persistent agent session in the underlying harness** (Devin, Antigravity, etc.). In planning mode the agent reuses one persistent harness session across mentions — context accumulates naturally inside the harness rather than being re-assembled by Kovan every time. In implementation mode the same holds: a persistent harness session executes one or more tasks, depending on how the work gets broken up. Kovan does not reinvent session state; it tracks which harness session serves which purpose.
- **Harness capability constraint:** only harnesses that support persistent/resumable sessions participate in plan mode for now. The main targets are Antigravity and Devin, both of which support resume; harnesses without resume are excluded from planning participation rather than emulated. This makes the harness-descriptor capability matrix load-bearing — it must record resume support.
- **Kovan's session UX is a window, not a concept.** Whatever session UI exists should closely parallel the underlying harness sessions: a way to manage and monitor them — steer, approve, inspect, stop — without leaving Kovan. Nothing more.
- **Mentioning your own agent** in a project conversation starts (or resumes) the planning session at that agent's designated machine/environment, with the project repo checked out and conversation context provided. The agent's critique posts back into the project conversation.
- **Mentioning someone else's agent** is a _request_, not a dispatch: the user who runs that agent must approve before anything starts on their machine. Machines are personal; execution is never silent.
- **Reply identity**: agent-authored messages to start — `project_messages.userId` may reference an agent's user row (`kind='agent'` already exists). Follow-up refinement: the agent's owner reviews what it wants to post — approve/deny/edit — and decides attribution (an approval step before agent-authored messages land in the stream).
- **Planning's central artifact is the markdown plan document.** The spec _is_ the plan; planning is the collaborative editing/critique of that document.
- **Graduation by approval.** When the plan document is approved, the project graduates to implementation mode. Default approver: the project owner/creator. Configurable per project (in project settings or the plan document itself) when stakeholder sign-off is needed.
- **One continuous planning mode per project.** Not a session per mention: the project is in planning mode — continuous conversation, evolving plan document, persistent agent participation — until it graduates.
- **Conversation context for agents: a fixed window to start.** The ~50 messages before the mention, plus the current plan document. Explore richer assembly (summaries, retrieval) only if the simple window proves insufficient.
- **Human mention notifications** are Slack-like attention requests: the baseline is simply letting the mentioned person know their attention was requested, with the project conversation as the obvious place tapping should lead.
- **Sessions recede from the UX vocabulary** (consequence for 4.6, above): sessions belong to agents; users manage projects, plans, conversations, and tasks.
- **How the request-approval flow appears on the approver's devices** remains an implementation-time decision.

Sequencing note: experiment workstreams reuse the project infrastructure built in 4.2/4.3 — durable conversation, persistent planning presences, machine execution, and approval — but are organization-scoped and free-form rather than projects without workspaces.

### Slice 5 — free-form experiments

**Product-direction reset, now implemented:** the first Slice 5 implementation had become too much workflow machinery too early — structured notes, research questions, decisions, experiment proposals, bespoke scratch-run records, generated canonical Markdown mirrors, and graduation copying/seeding. That structure made off-script work harder rather than easier and had not yet earned its maintenance cost. Slice 5 is therefore deliberately reduced to the durable core:

- an experiment is an organization-scoped object with a title, summary, simple active/archived lifecycle, participants, and a stable top-level `<slug>-<id-prefix>` directory;
- the organization configures an **experiments repository**. Until canonical organization repositories exist in Slice 6, that setting selects an existing repository-backed workspace as the substrate;
- the experiment directory is **free-form**. Kovan does not impose filenames, note formats, artifact taxonomies, run schemas, or a graduation workflow inside it;
- people use a durable experiment conversation to discuss the idea and ask agents for feedback, notes, scripts, data files, or execution;
- mentioning your own AI teammate dispatches work through the normal persistent-session/machine/repository machinery. The agent works in the experiments repository checkout and is instructed to treat the experiment directory as home: it may create/edit notes, scripts, data, and results, and run them when asked;
- mentioning someone else's AI teammate creates an owner-approval request first. Approval means the owner is lending both that persona and execution on their own machine; it is never silent;
- machines chosen for experiment work must actually hold the experiments repository, because file editing and script execution happen in the real checkout rather than in a bespoke scratch sandbox;
- execution uses ordinary branch/worktree isolation (`experiment/<directory>`), so agents do not edit the person's primary checkout directly; this is execution containment, not a schema or workflow imposed inside the experiment directory.

Implemented and deliberately preserved:

1. Experiment object and authorization: full organization members are implicit, organization collaborators require explicit participation, owners/organization admins manage, workspace-scoped credentials cannot widen into organization-scoped experiments, participant emails are hidden from non-managers, and the last owner is protected.
2. Experiments repository configuration/validation and protection against deleting the workspace while experiment history references it.
3. Durable conversation, home aggregation, and direct organization-scoped realtime message/invalidation fanout (`experiment.message` and `experiment.changed`).
4. Agent mention dispatch into persistent planning/work presences contained in the experiments workspace's default project. The experiment identity is explicit on the task; that project is execution containment, not a user-facing implementation project.
5. Foreign-agent approval requests, replies posted as the agent persona, and visible machine-loss/failure notices in the experiment conversation.
6. Mobile organization experiment list/create flow, experiments-repository setup, and a simple experiment home with conversation, directory explanation, lifecycle control, and agent-borrow approvals.

Deliberately removed rather than hidden:

- revisioned canonical notes;
- structured research questions, decisions, and experiment proposals;
- proposal lifecycle actions;
- bespoke scratch experiment run/input/output/artifact infrastructure;
- server-generated canonical file mirroring such as `questions.md`, `decisions.md`, or `experiments.md`;
- graduation status, project/workspace links, conversation copying, and task seeding;
- mobile structured-artifact controls.

Remaining later work, only when evidence shows it is useful:

1. Participant invitation UX beyond direct user-id backend primitives.
2. Better visibility into agent edits/runs and repository state from the experiment home.
3. Canonical organization repositories in Slice 6, replacing the current workspace-backed substrate bridge.
4. Any lightweight artifacts or promotion/graduation flow, but only after free-form usage demonstrates what shape is actually helpful.

### Slice 6 — repositories and observability

1. Introduce canonical organization repositories and many-to-many workspace associations.
2. Repo-qualify paths, credentials, machine capabilities, and artifacts.
3. Implement context/write selection and post-run observability.

Do **not** spend time on backward-compatible session APIs, dual writes, id preservation, or migration adapters for current disposable data. Do establish normal migration discipline before real hosted lab users create data.

## Harness-neutral delegated execution design

Option 2 means AI teammates must not be hardwired to Kovan's built-in detached runner. The first implementation slice is now in place:

- detached run requests carry an explicit harness/model/account binding;
- Claude Code and Codex use their existing unattended detached runners, with account environment propagation;
- Antigravity and Devin run through ACP with detached lifecycle cleanup and run-scoped approval mediation;
- direct delegation resolves execution on the host machine, never centrally on the server;
- missing binaries/accounts fail visibly in the teammate lane instead of falling back to Kovan;
- adding an AI participant exposes the host machine's configured execution choices;
- the session lane stores the portable harness/model choice, while account resolution remains local to the host;
- when work starts, the host reports the actual harness/model so lane metadata does not silently go stale;
- the fake ACP integration test proves a detached Devin run, permission mediation, model launch configuration, and clean-worktree behavior end to end at the desktop runner boundary.

An important semantic correction followed from implementation: harness choice should **not** be stored as a portable property of an AI teammate. Accounts, installed binaries, and model catalogs are host-scoped. The durable choice belongs to the session participant lane as a harness/model preference; the host machine resolves the account when work starts. Older participants without a stored preference fall back to the host's current first execution step.

Still incomplete:

1. A real credentialed external CLI run has not been manually proven in this development environment; fake ACP coverage is not a substitute for the live harness smoke matrix recorded in Slice 3.
2. Machine assignments now use first-class run records, manual reassignment, and offline queueing; automatic stale-lease recovery and richer host capability selection remain incomplete.
3. Mid-turn steering support varies by harness; unsupported steering queues for the next task honestly rather than pretending to interrupt.
4. Exact external subscription/seat cost is not portable or uniformly available, so built-in monthly dollar limits cannot meaningfully meter it.
5. Approval/permission mappings are now centralized, but their live behavior is uneven across harnesses and must be verified before making product claims.
6. Kovan-managed swarm orchestration has been removed and remains out of scope; do not rebuild it as part of direct teammate execution.
