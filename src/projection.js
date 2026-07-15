import { AGENTS, EVENTS, JOURNAL_DATES, SOURCES } from "./data.js";

const stateWeights = {
  observed: 1,
  accepted: 1,
  pending_sync: 0.8,
  duplicate: 0.65,
  conflict: 0.45,
  redacted: 0.5,
  quarantined: 0.2,
  failed: 0.15
};

const FOLD_LABEL = "后台 / 杂项";
const SCAFFOLD_PATTERNS = [
  /read the full prompt from stdin/i,
  /follow all safety gates/i,
  /do not print secrets/i,
  /execute it carefully/i,
  /\bapi\s*key\b|密钥|private key|bearer token|secret/i,
  /system-reminder/i,
  /environment_context/i
];

export function getEvents() {
  return EVENTS;
}

export function getSources() {
  return SOURCES;
}

export function sourceById(id) {
  return SOURCES.find((source) => source.sourceId === id);
}

export function agentMeta(agentId) {
  return AGENTS[agentId];
}

export function dates() {
  return JOURNAL_DATES;
}

export function eventsForDate(date, sourceEvents = EVENTS) {
  return sourceEvents
    .filter((event) => event.date === date)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
}

function classify(event) {
  const type = event.eventType;
  if (["blocked", "conflict", "quarantined"].includes(type) || ["conflict", "quarantined", "failed", "redacted"].includes(event.state)) return "blockers";
  if (["local-import", "activity-import", "mock-ui"].includes(event.sourceInstance)) return "activity";
  if (["artifact", "task_update", "decision", "source_captured", "handoff"].includes(type)) return "done";
  if (type === "learning") return "learned";
  if (type === "suggestion" || type === "sync_plan") return "tomorrow";
  return "done";
}

function pushLimited(list, value) {
  if (!list.includes(value)) list.push(value);
}

export function isDisplayNoise(event) {
  const project = event?.payload?.project || "";
  const title = event?.payload?.title || "";
  if (project === FOLD_LABEL || title === FOLD_LABEL) return true;
  return false;
}

export function displayLine(event) {
  if (!event?.payload) return "";
  const project = event.payload.project || "";
  const title = event.payload.title || "";
  const summary = event.payload.summary || "";
  const text = summary.trim();
  if (!text || isDisplayNoise(event)) return "";
  if (SCAFFOLD_PATTERNS.some((pattern) => pattern.test(text))) return "";
  if (project && text === project) return "";
  if (title && text === title) return "";
  return text;
}

function agentProjection(agentId, dayEvents) {
  const meta = AGENTS[agentId];
  const ownEvents = dayEvents.filter((event) => event.sourceAgent === agentId);
  const projection = {
    agentId,
    name: meta.name,
    role: meta.role,
    accent: meta.accent,
    activity: [],
    done: [],
    learned: [],
    tomorrow: [],
    blockers: [],
    projects: [],
    projectBreakdown: [],
    sessionCount: 0,
    sourceIds: [],
    events: ownEvents.map((event) => event.eventId)
  };

  const byProject = new Map();
  ownEvents.forEach((event) => {
    const bucket = classify(event);
    const line = displayLine(event);
    const realLine = Boolean(line);
    if (realLine && bucket === "activity") pushLimited(projection.activity, line);
    if (realLine && bucket === "done") pushLimited(projection.done, line);
    if (realLine && bucket === "learned") pushLimited(projection.learned, line);
    if (realLine && bucket === "tomorrow") pushLimited(projection.tomorrow, line);
    if (realLine && bucket === "blockers") pushLimited(projection.blockers, line);
    const proj = event.payload.project;
    if (proj && proj !== FOLD_LABEL) {
      pushLimited(projection.projects, proj);
      projection.sessionCount += event.payload.sessionCount || 1;
      if (!byProject.has(proj)) byProject.set(proj, { project: proj, count: 0, samples: [], blocker: false });
      const g = byProject.get(proj);
      g.count += event.payload.sessionCount || 1;
      if (realLine && g.samples.length < 3 && !g.samples.includes(line)) g.samples.push(line);
      if (bucket === "blockers") g.blocker = true;
    }
    event.sourceIds.forEach((sourceId) => pushLimited(projection.sourceIds, sourceId));
  });

  // Per-project breakdown (real projects only), busiest first — the report skeleton.
  projection.projectBreakdown = [...byProject.values()].sort((a, b) => b.count - a.count);
  // No fake placeholders — an empty agent is rendered honestly by the view (i18n).
  return projection;
}

function conversation(dayEvents) {
  return dayEvents.map((event) => ({
    id: `conv-${event.eventId}`,
    date: event.date,
    time: event.occurredAt.slice(11, 16),
    agentId: event.sourceAgent,
    kind: event.eventType === "handoff" ? "handoff" : event.eventType === "decision" ? "decision" : event.eventType === "sync_plan" ? "sync" : event.eventType === "conflict" ? "question" : "note",
    text: `${event.payload.title}：${event.payload.summary}`,
    sourceIds: event.sourceIds
  }));
}

// Build EXPLICIT cross-agent threads: an entry that replies to another entry (via
// parentEventId) forms a chain. We surface only chains where two or more
// different agents take part — agents referencing and pushing back on each other.
// Only permanently marked synthetic events are eligible; legacy/passive parent
// fields are ignored even if they exist.
function buildExplicitThreads(dayEvents) {
  const syntheticEvents = dayEvents.filter((event) => event.sourceInstance === "synthetic-demo");
  const byId = new Map(syntheticEvents.map((event) => [event.eventId, event]));
  const childrenOf = new Map();
  const isReply = new Set();
  syntheticEvents.forEach((event) => {
    if (event.parentEventId && byId.has(event.parentEventId)) {
      isReply.add(event.eventId);
      if (!childrenOf.has(event.parentEventId)) childrenOf.set(event.parentEventId, []);
      childrenOf.get(event.parentEventId).push(event);
    }
  });

  const node = (event, isRoot) => ({
    eventId: event.eventId,
    agentId: event.sourceAgent,
    name: AGENTS[event.sourceAgent].name,
    accent: AGENTS[event.sourceAgent].accent,
    time: event.occurredAt.slice(11, 16),
    stance: event.payload.stance || (isRoot ? "open" : ""),
    title: event.payload.title,
    summary: event.payload.summary
  });

  const collect = (event, isRoot) => {
    const out = [node(event, isRoot)];
    (childrenOf.get(event.eventId) || [])
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
      .forEach((child) => out.push(...collect(child, false)));
    return out;
  };

  const roots = syntheticEvents.filter((event) => childrenOf.has(event.eventId) && !isReply.has(event.eventId));

  return roots
    .map((root) => {
      const nodes = collect(root, true);
      const participants = [...new Set(nodes.map((entry) => entry.agentId))];
      return {
        rootId: root.eventId,
        topic: root.payload.title,
        nodes,
        participantCount: participants.length,
        hasDisagreement: nodes.some((entry) => entry.stance === "disagree"),
        time: nodes[0].time
      };
    })
    .filter((thread) => thread.participantCount >= 2)
    .sort((a, b) => (b.hasDisagreement ? 1 : 0) - (a.hasDisagreement ? 1 : 0) || a.time.localeCompare(b.time));
}

// Passive activity can prove shared project activity, never a relationship.
// Keep this projection neutral: participants are unordered and there is no
// parent, stance, direction, collaboration, handoff, agreement, or disagreement.
export function buildSharedActivity(dayEvents) {
  const passive = dayEvents.filter(
    (event) => ["local-import", "activity-import"].includes(event.sourceInstance) &&
      event.payload.project &&
      event.payload.project !== "后台 / 杂项"
  );
  const byProject = new Map();
  passive.forEach((event) => {
    const p = event.payload.project;
    if (!byProject.has(p)) byProject.set(p, []);
    byProject.get(p).push(event);
  });

  const shared = [];
  for (const [project, evs] of byProject) {
    const participants = [...new Set(evs.map((event) => event.sourceAgent))].sort();
    if (participants.length < 2) continue;
    shared.push({
      relationId: `shared-${project}`,
      label: "shared activity",
      project,
      participants,
      relationship: "unknown",
      evidence: evs.map((event) => event.eventId).sort(),
      summary: `${participants.length} declared Agent identities have activity in this project and calendar day; no relationship is claimed.`
    });
  }
  return shared.sort((a, b) => b.participants.length - a.participants.length || a.project.localeCompare(b.project));
}

// Only the permanently labeled synthetic demo may project v1 narrative threads.
// Real relationships come from the separate Receipt report projection.
function buildThreads(dayEvents) {
  return buildExplicitThreads(dayEvents).map((thread) => ({ ...thread, synthetic: true }));
}

function safety(dayEvents) {
  const counts = {
    accepted: 0,
    observed: 0,
    duplicates: 0,
    conflicts: 0,
    quarantined: 0,
    redacted: 0,
    pendingSync: 0
  };

  const items = dayEvents
    .filter((event) => !["accepted", "observed"].includes(event.state))
    .map((event) => {
      if (event.state === "duplicate") counts.duplicates += 1;
      if (event.state === "conflict") counts.conflicts += 1;
      if (event.state === "quarantined") counts.quarantined += 1;
      if (event.state === "redacted") counts.redacted += 1;
      if (event.state === "pending_sync") counts.pendingSync += 1;
      if (event.state === "failed") counts.quarantined += 1;
      return {
        id: `safety-${event.eventId}`,
        state: event.state,
        title: event.payload.title,
        explanation: safetyExplanation(event),
        traceId: event.traceId,
        eventId: event.eventId
      };
    });

  counts.accepted = dayEvents.filter((event) => event.state === "accepted").length;
  counts.observed = dayEvents.filter((event) => event.state === "observed").length;
  return { ...counts, items };
}

function safetyExplanation(event) {
  if (event.state === "duplicate") return "幂等键命中，重复事件被忽略，只保留第一条可读记录。";
  if (event.state === "conflict") return "多个 agent 对同一决策给出不同建议，需要用户确认后再沉淀。";
  if (event.state === "quarantined") return `schema 校验失败，原因：${event.payload.errorReason || "未知字段错误"}。`;
  if (event.state === "redacted") return "检测到形似 secret 的 mock 文本，已本地脱敏，不展示原值。";
  if (event.state === "pending_sync") return "仅进入 dry-run 队列，没有调用飞书 API。";
  if (event.state === "failed") return `模拟失败：${event.payload.errorReason || "可恢复错误"}。`;
  return "已记录为非标准状态，等待人工确认。";
}

export function buildDailyProjection(date, sourceEvents = EVENTS) {
  const dayEvents = eventsForDate(date, sourceEvents);
  const unresolvedCount = dayEvents.filter((event) => ["conflict", "quarantined", "failed", "redacted"].includes(event.state)).length;
  const syncCompleteness = dayEvents.length
    ? Math.round((dayEvents.reduce((sum, event) => sum + (stateWeights[event.state] || 0.5), 0) / dayEvents.length) * 100)
    : 0;
  const sourceIds = [...new Set(dayEvents.flatMap((event) => event.sourceIds))];
  const dateText = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "long",
    day: "numeric",
    weekday: "long"
  }).format(new Date(`${date}T12:00:00+08:00`));

  return {
    date,
    title: dateText,
    summary: summarizeDay(dayEvents),
    syncCompleteness,
    unresolvedCount,
    localStoreHealth: unresolvedCount >= 3 ? "warning" : "healthy",
    dryRunSyncState: dayEvents.some((event) => event.state === "pending_sync") ? "pending" : "ready",
    agents: Object.keys(AGENTS).map((agentId) => agentProjection(agentId, dayEvents)),
    conversation: conversation(dayEvents),
    threads: buildThreads(dayEvents),
    sharedActivity: buildSharedActivity(dayEvents),
    sourceIds,
    safety: safety(dayEvents)
  };
}

function summarizeDay(dayEvents) {
  if (dayEvents.length === 0) return "今天还没有同步，等待本地 mock 写入。";
  const observed = dayEvents.filter((event) => ["accepted", "observed"].includes(event.state)).length;
  const pending = dayEvents.filter((event) => event.state === "pending_sync").length;
  const conflicts = dayEvents.filter((event) => event.state === "conflict").length;
  return `共 ${dayEvents.length} 条本地活动，${observed} 条具有可观察活动证据，${pending} 条等待 dry-run 预览，${conflicts} 条状态待确认；relationship evidence: none。`;
}

// The daily report — daybook's main product. A readable, copyable, pushable
// one-page draft built purely from the day's events (never hand-written).
export function buildDailyReport(date, sourceEvents = EVENTS) {
  const daily = buildDailyProjection(date, sourceEvents);
  const dayEvents = eventsForDate(date, sourceEvents);
  const projectsSet = new Set(dayEvents.map((e) => e.payload.project).filter((p) => p && p !== "后台 / 杂项"));
  const sessionTotal = dayEvents.reduce((sum, e) => sum + (e.payload.sessionCount || 1), 0);
  // Per-agent sections (active agents only) — each carries its projectBreakdown so
  // the view can write a real "what they did" skeleton instead of pasting raw text.
  const sections = daily.agents.filter((a) => a.activity.length || a.done.length || a.learned.length || a.tomorrow.length || a.blockers.length || a.projectBreakdown.some((p) => p.samples.length));
  return {
    date,
    title: daily.title,
    eventCount: dayEvents.length,
    projectCount: projectsSet.size,
    agentCount: new Set(dayEvents.map((e) => e.sourceAgent)).size,
    sessionTotal,
    summarySource: "mechanical", // v2 LLM summary swaps this to "llm"; same slot, just a badge change
    sections,
    byAgent: daily.agents,
    threads: daily.threads,
    sharedActivity: daily.sharedActivity,
    tomorrow: daily.agents.flatMap((a) => a.tomorrow),
    risks: daily.agents.flatMap((a) => a.blockers),
    disagreements: daily.threads.filter((thread) => thread.hasDisagreement).length,
    sharedActivities: daily.sharedActivity.length,
    publishTargets: ["markdown", "codex", "claude_code", "hermes", "feishu"]
  };
}

// Collaboration view: turn one day's real events into swimlanes (row per agent,
// x = real time, chips = sessions colored by project) + cross-agent convergence
// (a project two+ agents both touched that day). Pure projection of existing data.
const COLLAB_PALETTE = ["#1261d6", "#168052", "#c9541a", "#7b4dd6", "#b7791f", "#0e8a8a", "#c93860", "#3a7d22"];
export function buildCollab(date, sourceEvents = EVENTS) {
  const dayEvents = eventsForDate(date, sourceEvents);
  const order = ["codex", "claude_code", "hermes"];
  const toMin = (iso) => { const [h, m] = iso.slice(11, 16).split(":"); return (+h) * 60 + (+m); };
  const projects = [...new Set(dayEvents.map((e) => e.payload.project).filter((p) => p && p !== "后台 / 杂项"))];
  const colorOf = (p) => { const i = projects.indexOf(p); return i < 0 ? "#9aa0a6" : COLLAB_PALETTE[i % COLLAB_PALETTE.length]; };

  const byProjAgents = new Map();
  dayEvents.forEach((e) => {
    const p = e.payload.project;
    if (!p || p === "后台 / 杂项") return;
    if (!byProjAgents.has(p)) byProjAgents.set(p, new Set());
    byProjAgents.get(p).add(e.sourceAgent);
  });
  const convergeProjects = new Set([...byProjAgents].filter(([, s]) => s.size >= 2).map(([p]) => p));

  const lanes = order.map((agentId) => {
    const evs = dayEvents.filter((e) => e.sourceAgent === agentId);
    return {
      agentId,
      name: AGENTS[agentId].name,
      accent: AGENTS[agentId].accent,
      count: evs.reduce((s, e) => s + (e.payload.sessionCount || 1), 0),
      projectCount: new Set(evs.map((e) => e.payload.project).filter((p) => p && p !== "后台 / 杂项")).size,
      chips: evs.map((e) => ({
        minutes: toMin(e.occurredAt),
        time: e.occurredAt.slice(11, 16),
        project: e.payload.project,
        color: colorOf(e.payload.project),
        summary: e.payload.summary,
        converge: convergeProjects.has(e.payload.project)
      })).sort((a, b) => a.minutes - b.minutes)
    };
  }).filter((l) => l.chips.length);

  const cards = lanes.map((l) => {
    const myConv = new Set(l.chips.map((c) => c.project).filter((p) => convergeProjects.has(p)));
    const others = new Set();
    myConv.forEach((p) => byProjAgents.get(p).forEach((a) => { if (a !== l.agentId) others.add(AGENTS[a].name); }));
    return { agentId: l.agentId, name: l.name, accent: l.accent, count: l.count, projectCount: l.projectCount, convergeWith: [...others] };
  });

  const allMin = lanes.flatMap((l) => l.chips.map((c) => c.minutes));
  const axisStart = allMin.length ? Math.floor(Math.min(...allMin) / 60) * 60 : 8 * 60;
  const axisEnd = allMin.length ? Math.ceil(Math.max(...allMin) / 60) * 60 : 24 * 60;
  const convergence = [...byProjAgents]
    .filter(([, s]) => s.size >= 2)
    .map(([p, s]) => ({ project: p, agents: [...s].map((a) => AGENTS[a].name), color: colorOf(p) }))
    .sort((a, b) => b.agents.length - a.agents.length);

  return {
    lanes, cards, convergence,
    legend: projects.slice(0, 8).map((p) => ({ name: p, color: colorOf(p) })),
    axisStart: Math.max(0, axisStart), axisEnd: Math.min(24 * 60, Math.max(axisEnd, axisStart + 120))
  };
}

export function buildWeeklyPreview(selectedDate, sourceEvents = EVENTS) {
  // Derive the week window from the actual events, newest first, so it aligns with
  // real (ingested) dates rather than the hardcoded seed calendar.
  const allDates = [...new Set(sourceEvents.map((event) => event.date))].sort((a, b) => b.localeCompare(a));
  const selectedIndex = Math.max(0, allDates.indexOf(selectedDate));
  const weekDates = allDates.slice(selectedIndex, selectedIndex + 7);
  const events = sourceEvents.filter((event) => weekDates.includes(event.date));
  const wins = events.filter((event) => event.sourceInstance === "synthetic-demo" && ["artifact", "task_update", "decision", "handoff", "source_captured"].includes(event.eventType) && event.state === "accepted").slice(0, 5);
  const learnings = events.filter((event) => event.eventType === "learning").slice(0, 5);
  const risks = events.filter((event) => ["conflict", "quarantined", "redacted", "failed"].includes(event.state)).slice(0, 5);
  const next = events.filter((event) => ["suggestion", "sync_plan"].includes(event.eventType)).slice(0, 5);

  return {
    range: `${weekDates[weekDates.length - 1] || selectedDate} 至 ${weekDates[0] || selectedDate}`,
    wins: wins.map((event) => `${AGENTS[event.sourceAgent].name}: ${event.payload.title}`),
    learnings: learnings.map((event) => `${AGENTS[event.sourceAgent].name}: ${event.payload.summary}`),
    risks: risks.map((event) => `${stateLabel(event.state)}: ${event.payload.title}`),
    nextActions: next.map((event) => `${AGENTS[event.sourceAgent].name}: ${event.payload.summary}`)
  };
}

export function buildDryRunSyncPlan(date, sourceEvents = EVENTS) {
  const daily = buildDailyProjection(date, sourceEvents);
  const weekly = buildWeeklyPreview(date, sourceEvents);
  return {
    id: `dry-run-${date}`,
    date,
    status: daily.dryRunSyncState === "pending" ? "pending" : "draft",
    externalCallsMade: false,
    targets: [
      {
        target: "feishu_doc_mock",
        title: "飞书 Doc 段落预览",
        mode: "append",
        preview: `${daily.title}\n${daily.summary}\n\n${daily.agents.map((agent) => `${agent.name}: ${agent.activity[0] || agent.done[0] || "no activity"}`).join("\n")}`
      },
      {
        target: "feishu_wiki_mock",
        title: "飞书 Wiki 放置位置",
        mode: "place_after_section",
        preview: `Agent Work Journal / ${date} / ${daily.unresolvedCount ? "Needs Review" : "Daily Notes"}`
      },
      {
        target: "feishu_base_mock",
        title: "飞书 Base 字段预览",
        mode: "upsert",
        preview: "按 date + agent + eventId upsert。本地模拟，不写入外部系统。",
        fields: {
          Date: date,
          Completeness: `${daily.syncCompleteness}%`,
          Events: String(eventsForDate(date, sourceEvents).length),
          "Unresolved": String(daily.unresolvedCount),
          "Weekly Range": weekly.range
        }
      }
    ]
  };
}

export function stateLabel(state) {
  const labels = {
    accepted: "Accepted",
    observed: "Observed activity",
    duplicate: "Duplicate ignored",
    conflict: "Conflict",
    quarantined: "Quarantined",
    redacted: "Redacted",
    pending_sync: "Pending dry-run",
    failed: "Recoverable failure"
  };
  return labels[state] || state;
}
