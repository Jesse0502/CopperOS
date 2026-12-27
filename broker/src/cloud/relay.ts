// Every WebSocket event, the hosted counterpart of index.ts. It speaks the
// same protocol as the local broker, so the extension's panel works the same
// against either. Quick things are answered here — the chat list, switching
// chats, settings, a cancel. A task, or the answer a paused task was waiting
// on, starts the agent Lambda, which runs it and reports straight to the
// browser; the extension's op results come back through here and are handed
// to that task's worker connection.

import {
  AdminDeleteUserCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { createHash } from "node:crypto";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import type { APIGatewayProxyResultV2, APIGatewayProxyWebsocketEventV2 } from "aws-lambda";
import { Agent, listChats } from "../agent.js";
import { requestChatId, requestMessage, type AskOutcome } from "../bridge.js";
import {
  getStoredConfig,
  initConfig,
  jevFor,
  listModels,
  ownKeyAllowed,
  PLATFORM_MODEL,
  setConfig,
  usesPlatformKey,
  type LLMConfig,
  type Provider,
} from "../config.js";
import { setCurrent, type ApprovalMode } from "../session.js";
import { addUserMemory, deleteMemoryByKey, memoriesForPage } from "../memory.js";
import { taskExtras } from "../task-extras.js";
import { withJev } from "../jev.js";
import { busy, CloudStore, deleteUserData, type ChatItem } from "../store/cloud.js";
import { useStore } from "../store/store.js";
import {
  forgetConnection,
  getConnection,
  post,
  postToExtensions,
  recordConnection,
  workersOf,
  type Kind,
} from "./connections.js";
import { deleteWorkflow, listWorkflows, saveWorkflow } from "../workflows.js";
import { usageSummary } from "./billing.js";
import { startAgent } from "./agent-start.js";
import { cancelChat, setApprovalMode, setSupervisor } from "./chat-control.js";
import type { DraftJob } from "./jobs.js";
import { dynamoLedger, installBilling, loadLimits, loadRuntime } from "./ledger.js";
import { aiApps, aiLoosening, revokeAiApp, setAiLoosening } from "./ai-apps.js";
import { dynamoAuthStore } from "./mcp-store.js";
import {
  BillingError,
  billingState,
  cancelSubscription,
  openPortal,
  startCheckout,
  stripeClient,
  type BillingDeps,
  type Purchase,
} from "./stripe.js";
import { syncFromStripe } from "./stripe-events.js";
import { emailSurvey, saveSurvey, SurveyError, surveyFor } from "./survey.js";

const store = new CloudStore();
useStore(store);
// The rule that only Foundry runs on its own key needs to be known here too:
// the relay answers Settings, and refuses what a plan does not allow.
installBilling();
const lambda = new LambdaClient({});
const cognito = new CognitoIdentityProviderClient({});

/** What the authorizer said about the connection, on every event for it. */
type Event = APIGatewayProxyWebsocketEventV2 & {
  requestContext: { authorizer?: { userId?: string; kind?: Kind; chatId?: string } };
};

const OK = { statusCode: 200 };

// One line per message, so an incident can be traced message by message: its type, a hash of
// the account (the same account always gives the same hash; hash a sub to find its lines), the
// chat, and what happened. Never the message's content.
const userTag = (userId: string | null | undefined) =>
  userId ? createHash("sha256").update(userId).digest("hex").slice(0, 12) : "unknown";
function trace(type: unknown, userId: string | null | undefined, chatId: unknown, outcome: string): void {
  const kind = String(type ?? "").replace(/[^A-Za-z0-9_]/g, "").slice(0, 32) || "?";
  const chat = typeof chatId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(chatId) ? chatId : chatId == null ? "-" : "invalid";
  console.log(`[relay] ${kind} · user ${userTag(userId)} · chat ${chat} · ${outcome}`);
}

export async function handler(event: Event): Promise<APIGatewayProxyResultV2> {
  const { routeKey, connectionId } = event.requestContext;
  const auth = event.requestContext.authorizer ?? {};

  if (routeKey === "$connect") {
    if (!auth.userId) return { statusCode: 401 };
    await recordConnection(connectionId, auth.userId, auth.kind ?? "extension", auth.chatId);
    trace("connect", auth.userId, auth.chatId ?? null, auth.kind ?? "extension");
    return OK;
  }
  if (routeKey === "$disconnect") {
    await forgetConnection(connectionId);
    return OK;
  }

  let msg: any;
  try {
    msg = JSON.parse(event.body ?? "{}");
  } catch {
    trace("unparsable", auth.userId, null, "refused");
    return { statusCode: 400 };
  }
  // A ping only keeps the connection busy. Nobody reads a pong, and each
  // message is billed, so it gets no answer and no lookup.
  if (msg.type === "ping") return OK;
  // Chat ids are made by the server (session.ts newId); anything else is refused before it reaches a table key.
  if (msg.chatId != null && !(typeof msg.chatId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(msg.chatId))) {
    trace(msg.type, auth.userId, msg.chatId, "refused: bad chat id");
    return { statusCode: 400 };
  }

  const who = auth.userId
    ? { userId: auth.userId, kind: auth.kind ?? "extension" }
    : await getConnection(connectionId);
  if (!who) {
    trace(msg.type, null, msg.chatId, "refused: unknown connection");
    return { statusCode: 410 };
  }

  // A worker only keeps its connection alive; everything it says goes
  // straight to the browser.
  if (who.kind === "worker") return OK;

  // An op result (whole, or a chunk of a big one) for a running task.
  if (msg.type === "chunk" || (typeof msg.id === "string" && "ok" in msg)) {
    // A big result arrives in many chunks; only whole results get a line.
    if (msg.type !== "chunk") trace("result", who.userId, msg.chatId, msg.ok ? "ok" : "failed");
    await Promise.all((await workersOf(who.userId)).map((w) => post(w.connectionId, msg)));
    return OK;
  }

  try {
    await handle(who.userId, connectionId, msg);
    trace(msg.type, who.userId, msg.chatId, "handled");
  } catch (err) {
    trace(msg.type, who.userId, msg.chatId, "error");
    console.error(`[relay] ${msg.type}: ${String((err as Error)?.stack ?? err)}`);
    await post(connectionId, {
      type: "agent_event",
      event: "error",
      chatId: typeof msg.chatId === "string" ? msg.chatId : null,
      text: `Something went wrong: ${String((err as Error)?.message ?? err)}`,
    });
  }
  return OK;
}

async function handle(userId: string, from: string, msg: any): Promise<void> {
  await initConfig(userId);
  // Whatever Jev this message's work calls on (a memory being saved, say) is the user's: see jevFor.
  return withJev(jevFor(userId), () => handleAs(userId, from, msg));
}

async function handleAs(userId: string, from: string, msg: any): Promise<void> {
  const reply = (message: unknown) => post(from, message);
  const say = (event: string, chatId: string | null, text: string) =>
    postToExtensions(userId, { type: "agent_event", event, chatId, text });

  switch (msg.type) {
    case "hello": {
      // Anything waiting on the person, in any chat, is shown again first —
      // the browser may have lost track of it along with its service worker.
      const items = await store.chatItems(userId);
      for (const item of items) if (item.pending) await reply(requestMessage(item.pending));
      const agent =
        typeof msg.chatId === "string"
          ? await Agent.forChat(userId, msg.chatId)
          : await Agent.resumeLast(userId);
      const id = agent.info().id;
      await setCurrent(userId, id);
      await reply({ type: "chat_state", ...state(agent, items.find((c) => c.chatId === id)) });
      return;
    }

    case "reset": {
      const agent = Agent.blank(userId);
      await setCurrent(userId, agent.info().id);
      await reply({ type: "chat_state", ...state(agent, undefined) });
      return;
    }

    case "switch_chat": {
      if (typeof msg.id !== "string") return;
      const agent = await Agent.forChat(userId, msg.id);
      await setCurrent(userId, msg.id);
      await reply({ type: "chat_state", ...state(agent, (await store.chatItem(userId, msg.id)) ?? undefined) });
      return;
    }

    case "list_chats": {
      const running = new Set((await store.chatItems(userId)).filter((c) => busy(c)).map((c) => c.chatId));
      await reply({ type: "chats", chats: await listChats(userId, running) });
      return;
    }

    case "task": {
      if (typeof msg.text !== "string" || !msg.text.trim()) return;
      const chatId = typeof msg.chatId === "string" ? msg.chatId : Agent.blank(userId).info().id;
      if (!(await store.claimRun(userId, chatId, msg.text))) {
        await say("error", chatId, "This chat is already running a task — cancel it, or start/switch to another chat.");
        return;
      }
      const extras = taskExtras(msg);
      await say("start", chatId, msg.text);
      if (extras.rules) await say("rules", chatId, extras.rules);
      await startAgent({ kind: "run", text: msg.text, extras, userId, chatId, connectionId: from });
      return;
    }

    case "approval":
    case "answers": {
      if (typeof msg.id !== "string") return;
      const chatId = requestChatId(msg.id);
      if (!chatId) return;
      const item = await store.chatItem(userId, chatId);
      // Answered twice, or its task was cancelled since: nothing waits on it.
      if (!item || item.pending?.id !== msg.id) return;
      const answer =
        msg.type === "approval"
          ? msg.approved
            ? ("approved" as const)
            : ("denied" as const)
          : askOutcome(msg);
      const usedMs = item.run?.usedMs ?? 0;
      if (!(await store.claimRun(userId, chatId, item.run?.task ?? null, msg.id, usedMs))) return;
      await startAgent({ kind: "resume", requestId: msg.id, answer, userId, chatId, connectionId: from });
      return;
    }

    case "cancel": {
      if (typeof msg.chatId !== "string") return;
      await cancelChat(userId, msg.chatId);
      return;
    }

    case "set_approval_mode": {
      if (typeof msg.chatId !== "string" || !["all", "submits", "none"].includes(msg.mode)) return;
      await setApprovalMode(userId, msg.chatId, msg.mode as ApprovalMode);
      return;
    }

    case "set_supervisor": {
      if (typeof msg.chatId !== "string") return;
      await setSupervisor(userId, msg.chatId, msg.on === true);
      return;
    }

    case "list_memories":
    case "add_memory":
    case "delete_memory": {
      try {
        if (msg.type === "add_memory") await addUserMemory(userId, String(msg.text ?? ""));
        if (msg.type === "delete_memory") await deleteMemoryByKey(userId, String(msg.key ?? ""));
        await reply({
          type: "memories",
          memories: await memoriesForPage(userId),
          ...(msg.type !== "list_memories" ? { done: msg.type } : {}),
        });
      } catch (err) {
        await reply({ type: "memories", error: String((err as Error)?.message ?? err) });
      }
      return;
    }

    case "get_ai_access":
    case "set_ai_access":
    case "revoke_ai_app": {
      try {
        const auth = dynamoAuthStore();
        if (msg.type === "set_ai_access") await setAiLoosening(userId, msg.loosening === true);
        if (msg.type === "revoke_ai_app") await revokeAiApp(userId, String(msg.clientId ?? ""), auth);
        await reply({
          type: "ai_access",
          url: process.env.MCP_URL ?? null,
          loosening: await aiLoosening(userId),
          apps: await aiApps(userId, auth),
          ...(msg.type !== "get_ai_access" ? { done: msg.type } : {}),
        });
      } catch (err) {
        console.error(`[relay] ${msg.type}: ${String((err as Error)?.stack ?? err)}`);
        await reply({ type: "ai_access", error: "Could not load your MCP settings. Try again in a moment." });
      }
      return;
    }

    case "get_billing": {
      const stripe = await stripeClient();
      // No key stored on this stage: nothing is for sale yet, and Settings says so.
      if (!stripe) {
        await reply({ type: "billing", enabled: false });
        return;
      }
      try {
        // What Stripe holds is applied first, in case its webhook was missed or is still on its way.
        const caughtUp = await catchUp(userId, billingDeps(stripe));
        await reply({ type: "billing", enabled: true, ...(await billingState(userId, billingDeps(stripe))) });
        if (caughtUp) {
          await reply({
            type: "usage",
            ownKey: !usesPlatformKey(userId),
            usage: await usageSummary(userId, dynamoLedger, loadLimits, Date.now(), loadRuntime),
          });
        }
      } catch (err) {
        console.error(`[billing] could not read the billing state: ${String((err as Error)?.stack ?? err)}`);
        await reply({ type: "billing", enabled: false, error: "Could not load plans right now. Try again in a moment." });
      }
      return;
    }

    case "billing_checkout":
    case "billing_portal": {
      const stripe = await stripeClient();
      if (!stripe) {
        await reply({ type: "billing_url", error: "Payments are not set up yet." });
        return;
      }
      try {
        const deps = billingDeps(stripe);
        if (msg.type === "billing_portal") {
          await reply({ type: "billing_url", kind: "portal", url: await openPortal(userId, deps) });
          return;
        }
        // What the page names is looked up among what is on sale, never trusted as a price.
        const purchase: Purchase =
          typeof msg.priceId === "string" ? { kind: "credits", priceId: msg.priceId } : { kind: "plan", plan: String(msg.plan ?? "") };
        const done = await startCheckout(userId, await emailOf(userId), purchase, deps);
        await reply({ type: "billing_url", ...done });
      } catch (err) {
        if (!(err instanceof BillingError)) console.error(`[billing] ${msg.type} failed: ${String((err as Error)?.stack ?? err)}`);
        await reply({
          type: "billing_url",
          error: err instanceof BillingError ? err.message : "Something went wrong with payments. Try again in a moment.",
        });
      }
      return;
    }

    case "list_workflows":
    case "save_workflow":
    case "delete_workflow": {
      try {
        const workflows =
          msg.type === "save_workflow"
            ? await saveWorkflow(userId, { id: msg.id, name: msg.name, steps: msg.steps })
            : msg.type === "delete_workflow"
              ? await deleteWorkflow(userId, msg.id)
              : await listWorkflows(userId);
        await reply({ type: "workflows", workflows, ...(msg.type !== "list_workflows" ? { done: msg.type } : {}) });
      } catch (err) {
        await reply({ type: "workflows", error: String((err as Error)?.message ?? err) });
      }
      return;
    }

    case "workflow_draft": {
      // Writing a chat up as steps is a model call, and the model's key is the
      // agent's alone: it answers the browser itself.
      if (typeof msg.chatId !== "string") {
        await reply({ type: "workflow_draft", error: "Open the chat you want to save first." });
        return;
      }
      const job: DraftJob = {
        kind: "draft",
        userId,
        chatId: msg.chatId,
        ...(typeof msg.text === "string" && msg.text.trim() ? { request: msg.text.slice(0, 4000) } : {}),
      };
      await lambda.send(
        new InvokeCommand({
          FunctionName: process.env.AGENT_FUNCTION,
          InvocationType: "Event",
          Payload: Buffer.from(JSON.stringify(job)),
        }),
      );
      return;
    }

    case "get_config": {
      await reply(configMessage(userId));
      return;
    }

    case "get_usage": {
      await reply({
        type: "usage",
        // On a key of their own nothing is metered; the plan is still theirs.
        ownKey: !usesPlatformKey(userId),
        usage: await usageSummary(userId, dynamoLedger, loadLimits, Date.now(), loadRuntime),
      });
      return;
    }

    case "get_survey": {
      // Asked after a task finishes. No answer means there is nothing to show.
      try {
        const survey = await surveyFor(userId);
        if (survey) await reply({ type: "survey", survey });
      } catch (err) {
        console.error(`[relay] get_survey: ${String((err as Error)?.stack ?? err)}`);
      }
      return;
    }

    case "survey_submit": {
      try {
        const answers = await saveSurvey(userId, msg.id, msg.answers);
        await reply({ type: "survey_result", ok: true });
        // Saved either way: an email that fails is not the person's problem.
        if (answers) {
          await emailSurvey(answers, await emailOf(userId)).catch((err) =>
            console.error(`[relay] survey not emailed: ${String((err as Error)?.message ?? err)}`),
          );
        }
      } catch (err) {
        if (!(err instanceof SurveyError)) console.error(`[relay] survey_submit: ${String((err as Error)?.stack ?? err)}`);
        await reply({
          type: "survey_result",
          ok: false,
          error: err instanceof SurveyError ? err.message : "Your answers didn't go through. Try again in a moment.",
        });
      }
      return;
    }

    case "set_config": {
      const patch = (msg.patch ?? {}) as Partial<Record<keyof LLMConfig, any>>;
      if (patch.provider === "ollama") {
        await reply({
          type: "agent_event",
          event: "error",
          chatId: null,
          text: "Ollama runs on your own computer, so the hosted CopperOS cannot reach it. Choose OpenRouter or OpenAI.",
        });
        await reply(configMessage(userId));
        return;
      }
      delete patch.ollama;
      // Keys are never sent to the page, so it sends them back blank: blank
      // means "keep the one saved".
      for (const p of ["openai", "openrouter", "jev"] as const) {
        if (patch[p] && !patch[p].apiKey) delete patch[p].apiKey;
      }
      // Removing a saved key is said outright ({ clear: true }), since blank means "keep it".
      for (const p of ["openai", "openrouter", "jev"] as const) {
        if (patch[p]?.clear === true) patch[p] = { ...patch[p], apiKey: "" };
        if (patch[p] && p !== "jev") delete patch[p].clear;
      }
      // A panel from when there was an own-key switch may still send it.
      delete (patch as Record<string, unknown>).useOwnKey;
      // A model and key of the user's own are only theirs to set on Foundry, which
      // runs on them as soon as a key is saved; everyone else runs on CopperOS's.
      if (!ownKeyAllowed(userId)) {
        for (const k of ["provider", "openai", "openrouter", "jev"] as const) delete patch[k];
      }
      await setConfig(userId, patch);
      await reply(configMessage(userId));
      return;
    }

    case "delete_account": {
      // Stop anything still running first, and wait for it to finish, so
      // nothing writes after the delete.
      for (const w of await workersOf(userId)) await post(w.connectionId, { type: "cancel" });
      for (let waited = 0; waited < 20_000 && (await workersOf(userId)).length > 0; waited += 1000) {
        await new Promise((r) => setTimeout(r, 1000));
      }
      // A subscription that outlived its account would go on being charged for
      // nothing: it stops first, and if it cannot be stopped nothing is deleted.
      try {
        const stripe = await stripeClient();
        if (stripe && (await cancelSubscription(userId, billingDeps(stripe)))) console.log("[relay] cancelled an account's subscription");
      } catch (err) {
        console.error(`[billing] could not cancel a subscription: ${String((err as Error)?.stack ?? err)}`);
        await reply({
          type: "agent_event",
          event: "error",
          chatId: null,
          text: "Your account was not deleted: your subscription could not be cancelled just now. Try again in a minute, or cancel it from Manage billing first.",
        });
        return;
      }
      const removed = await deleteUserData(userId);
      // Whatever AI apps were connected to the account lose their access with it.
      const connected = process.env.MCP_AUTH_TABLE ? await dynamoAuthStore().deleteUser(userId) : 0;
      await deleteSignIn(userId);
      console.log(`[relay] deleted an account: ${removed.items} items, ${removed.transcripts} transcripts, ${connected} AI app records`);
      await postToExtensions(userId, { type: "account_deleted" });
      return;
    }

    case "list_models": {
      const provider = msg.provider as Provider;
      try {
        if (provider === "ollama") throw new Error("Ollama is not available in the hosted CopperOS.");
        await reply({ type: "models", provider, models: await listModels(userId, provider) });
      } catch (err) {
        await reply({ type: "models", provider, error: String((err as Error)?.message ?? err) });
      }
      return;
    }
  }
}

function state(agent: Agent, item: ChatItem | undefined) {
  const info = agent.info();
  const running = busy(item);
  return {
    id: info.id,
    events: agent.replay(),
    running,
    task: running ? (item?.run?.task ?? info.lastTask) : null,
    approvalMode: info.approvalMode,
    supervisor: info.supervisor,
  };
}

function askOutcome(msg: any): AskOutcome {
  if (msg.dismissed) return "dismissed";
  return {
    answers: (Array.isArray(msg.answers) ? msg.answers : []).map((a: unknown) =>
      typeof a === "string" && a.trim() ? a.trim() : null,
    ),
  };
}

/** The Settings page's view of an account: what it saved, and the model everyone else runs on. */
function configMessage(userId: string) {
  return {
    type: "config",
    config: withoutKeys(getStoredConfig(userId)),
    platformModel: PLATFORM_MODEL,
    // Only a plan that allows it (Foundry) runs on the person's own key.
    ownKeyAllowed: ownKeyAllowed(userId),
    // Whether this user's runs have Jev, which the supervisor needs: a Foundry account only with its own key.
    jevOn: jevFor(userId) !== null,
  };
}

/** Settings as the page may see them: which keys are saved, never the keys. */
function withoutKeys(config: LLMConfig) {
  return {
    ...config,
    openai: { model: config.openai.model, apiKey: "", hasKey: Boolean(config.openai.apiKey) },
    openrouter: { model: config.openrouter.model, apiKey: "", hasKey: Boolean(config.openrouter.apiKey) },
    jev: { apiKey: "", hasKey: Boolean(config.jev.apiKey) },
  };
}

// When each account last caught up with Stripe in this Lambda: the panel asks
// every few seconds while a payment page is open, and Stripe need not be asked as often.
const caughtUpAt = new Map<string, number>();
const CATCH_UP_EVERY_MS = 10_000;

/** Applies what Stripe holds for the account; true when that changed its plan or credits. Never throws. */
async function catchUp(userId: string, deps: BillingDeps): Promise<boolean> {
  const now = Date.now();
  if (now - (caughtUpAt.get(userId) ?? 0) < CATCH_UP_EVERY_MS) return false;
  caughtUpAt.set(userId, now);
  if (caughtUpAt.size > 1000) caughtUpAt.delete(caughtUpAt.keys().next().value!);
  try {
    const before = await deps.ledger.account(userId);
    const notes = await syncFromStripe(userId, deps, now);
    const after = await deps.ledger.account(userId);
    const changed = before.plan !== after.plan || before.planUntil !== after.planUntil || before.credits !== after.credits;
    if (changed) console.log(`[billing] caught up with Stripe for ${userId}: ${notes.join("; ")}`);
    if (changed) await initConfig(userId);
    return changed;
  } catch (err) {
    // The plan as last stored is still a plan to show.
    console.error(`[billing] could not catch up with Stripe: ${String((err as Error)?.message ?? err)}`);
    return false;
  }
}

function billingDeps(stripe: NonNullable<Awaited<ReturnType<typeof stripeClient>>>): BillingDeps {
  return { stripe, ledger: dynamoLedger, returnUrl: process.env.BILLING_RETURN_URL ?? "https://copper.jassydev.com/billing/" };
}

/** The email on the user's sign-in, so the payment page can open with it filled in; null if there is none to find. */
async function emailOf(userId: string): Promise<string | null> {
  try {
    const found = await cognito.send(
      new ListUsersCommand({ UserPoolId: process.env.USER_POOL_ID, Filter: `sub = "${userId.replace(/"/g, "")}"`, Limit: 1 }),
    );
    return found.Users?.[0]?.Attributes?.find((a) => a.Name === "email")?.Value ?? null;
  } catch {
    return null;
  }
}

/** The user's Cognito sign-in, found by the id the token carries (for Google users it differs from their username). */
async function deleteSignIn(userId: string): Promise<void> {
  const pool = process.env.USER_POOL_ID;
  const found = await cognito.send(
    new ListUsersCommand({ UserPoolId: pool, Filter: `sub = "${userId.replace(/"/g, "")}"`, Limit: 1 }),
  );
  const username = found.Users?.[0]?.Username;
  if (username) await cognito.send(new AdminDeleteUserCommand({ UserPoolId: pool, Username: username }));
}
