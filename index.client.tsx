import { useSettingsShortcut } from "./client/settings-shortcut";
import { boardReadiness, type BoardReadiness } from "./shared/readiness";
import { DecisionBadge, publishDecisionCount } from "./client/decision-badge";
import { decisionCount } from "./shared/decision-count";
import type { z } from "zod";
import { useRpc, type PluginClientContext, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { boardScope, boardSnapshot, saveNote, setReporting } from "./shared/contract";
import { boardTasks, importOpenPullTasks, saveBoardTask, type BoardTasksView, type ImportOpenPullTasksInput, type SaveTaskInput } from "./shared/tasks";
import { BoardLanguageProvider, useBoardLanguage } from "./client/language";
import { BoardView } from "./client/board";
import { registerCoordinatorWorkspaceControls } from "./client/coordinator-workspace";
import { useCoordinatorRequestDraftPersistence } from "./client/use-coordinator-request-draft";
import { NoteEditor } from "./client/note-editor";
import { SessionPhotoMessage } from "./client/session-photos";
import { boardPhotoMessageSchema, isBoardPhotoMessage } from "./shared/session-photos";
import { BoardReplyMessageView, ChatQuestionMessage } from "./client/chat-question";
import { BOARD_REPLY_KIND, boardReplyItem, boardReplyMessageSchema, CHAT_QUESTION_KIND, chatQuestionItem, chatQuestionSchema } from "./shared/chat-question";
import type { NoteInput, Snapshot } from "./client/model";

function HostBoard({ params, host, theme, layout, navigation }: PluginScreenProps) {
  const getBoard = useRpc(boardSnapshot);
  const getTasks = useRpc(boardTasks);
  const saveTaskRpc = useRpc(saveBoardTask);
  const importPullTasksRpc = useRpc(importOpenPullTasks);
  const readyRpc = useRpc(boardReadiness);
  const readyRef = useRef(readyRpc);
  readyRef.current = readyRpc;
  const tasksRef = useRef(getTasks);
  tasksRef.current = getTasks;
  const [readiness, setReadiness] = useState<BoardReadiness | null>(null);
  const [tasksView, setTasksView] = useState<BoardTasksView | null>(null);
  const save = useRpc(saveNote);
  const changeReporting = useRpc(setReporting);
  const configure = useRpc(boardScope);
  const [changing, setChanging] = useState(false);
  const [scopeError, setScopeError] = useState<string | null>(null);
  const read = useRef(getBoard);
  read.current = getBoard;
  const latest = useRef(0);
  const pending = useRef(false);
  const active = useRef(false);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [editing, setEditing] = useState<string | null>(null);

  const refreshTasks = useCallback(async () => {
    try {
      const nextTasks = await tasksRef.current({});
      if (active.current) setTasksView(nextTasks);
    } catch {
      // Older server bundles may not expose board.tasks yet; keep preview mode working.
    }
  }, []);

  const refresh = useCallback(async (background = false, fresh = true) => {
    if (!active.current || (pending.current && background)) return;
    const request = ++latest.current;
    pending.current = true;
    if (!background) setLoading(true);
    try {
      const [next] = await Promise.all([
        read.current(fresh ? { fresh: true } : {}),
        refreshTasks(),
      ]);
      if (active.current && request === latest.current) {
        setSnapshot(next);
        publishDecisionCount(host.id, decisionCount(next));
        setError(null);
        setUpdatedAt(new Date());
      }
    } catch (e) {
      if (active.current && request === latest.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (active.current && request === latest.current) {
        pending.current = false;
        setLoading(false);
      }
    }
  }, [host.id, refreshTasks]);

  useEffect(() => {
    active.current = true;
    void refresh(false, false);
    const initial = latest.current;
    // Existing installations may briefly have the old server bundle. The full
    // snapshot still follows its normal path if early readiness is unavailable.
    void readyRef.current({}).then(value => {
      if (active.current && latest.current === initial) setReadiness(value);
    }).catch(() => {});
    const timer = setInterval(() => void refresh(true, false), 30_000);
    return () => { clearInterval(timer); active.current = false; latest.current++; };
  }, [refresh]);

  async function updateScope(input: z.input<typeof boardScope.input>) {
    setChanging(true); setScopeError(null);
    try { await configure(input); setSnapshot(null); setReadiness(null); setEditing(null); await refresh(); }
    catch (e) { setScopeError(e instanceof Error ? e.message : String(e)); }
    finally { setChanging(false); }
  }

  const onSave = async (input: NoteInput) => {
    const result = await save(input);
    await refresh();
    return result;
  };
  const onSaveTask = async (input: SaveTaskInput) => {
    const result = await saveTaskRpc(input);
    await refreshTasks();
    return result;
  };
  const onImportOpenPulls = async (pulls: ImportOpenPullTasksInput["pulls"]) => {
    const result = await importPullTasksRpc({ pulls });
    await refreshTasks();
    return result;
  };
  const session = editing && snapshot?.sessions.find((row) => row.id === editing);
  return <>
    <BoardView initialSettings={params?.view === "settings"} hostId={host.id} hostLabel={host.label} onOpenHostSession={navigation ? (serverId, agentId) => navigation.openAgent({ serverId, agentId }) : undefined} layout={layout} theme={theme} snapshot={snapshot} readiness={readiness} tasksView={tasksView} onSaveTask={onSaveTask} onImportOpenPulls={onImportOpenPulls} loading={loading} updatedAt={updatedAt} error={scopeError || error}
      changing={changing} coordinator={snapshot?.coordinator}
      onProject={(projectId, enabled) => void updateScope({kind: "project", projectId, enabled})}
      onCoordinator={sessionId => void updateScope({kind: "coordinator", sessionId})}
      onRefresh={() => void refresh()} onOpen={navigation ? id => navigation.openAgent({
        agentId: id, serverId: snapshot?.sessions.find(row => row.id === id)?.serverId ?? host.id,
      }) : undefined} onEdit={setEditing} />
    {session && <NoteEditor key={session.id} session={session} note={snapshot?.notes[session.id]} theme={theme}
      onClose={() => setEditing(null)} onSave={onSave}
      onSetReporting={async (enabled) => { const result = await changeReporting({ sessionId: session.id, enabled }); await refresh(); return result.ok; }} />}
  </>;
}

function BoardScreen(props: PluginScreenProps) {
  return <BoardLanguageProvider key={props.host.id}><HostBoard {...props} /></BoardLanguageProvider>;
}

const boardTitle = "세션별 코디네이터 보드";
const englishBoardTitle = "Session Coordinator Board";

function LocalSidebarItem({ host, theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const { language, t } = useBoardLanguage();
  useSettingsShortcut(currentScreen?.screenId === "board" ? null : () =>
    openScreen({ screenId: "board", params: { language, view: "settings" } }));
  return <SidebarRow icon="LayoutDashboard" label={t(boardTitle, englishBoardTitle)} active={currentScreen?.screenId === "board"}
    trailing={<DecisionBadge key={host.id} host={host.id} theme={theme} />}
    onPress={() => openScreen({ screenId: "board", params: { language } })} />;
}

function SidebarItem(props: PluginSidebarItemProps) {
  useCoordinatorRequestDraftPersistence();
  return <BoardLanguageProvider><LocalSidebarItem {...props} /></BoardLanguageProvider>;
}

export default function contribute(client: PluginClientContext): () => void {
  const removeScreen = client.addScreen({ id: "board", title: params => params.language === "en" ? englishBoardTitle : boardTitle, Component: BoardScreen });
  const removeSidebarItem = client.addSidebarHeaderItem({ id: "board", title: boardTitle, Component: SidebarItem });
  const removeWorkspaceControls = registerCoordinatorWorkspaceControls(client);
  const removePhotoRenderer = client.addTimelineRenderer({
    kind: "session-photos", version: 1, schema: boardPhotoMessageSchema, Component: SessionPhotoMessage,
  });
  const removePhotoTransformer = client.addTimelineTransformer({
    id: "session-photos", query: { itemType: "user_message" },
    transform({ item }) {
      const messageId = item.clientMessageId ?? item.messageId;
      // A board reply without photos shows the person's words without the board's context.
      if (!messageId || !isBoardPhotoMessage(messageId)) return boardReplyItem(item.text);
      return { items: [{ type: "plugin", kind: "session-photos", version: 1, data: { messageId, text: item.text } }] };
    },
  });
  // A session message ending in a question block shows its options in the session's own conversation too.
  const removeQuestionRenderer = client.addTimelineRenderer({
    kind: CHAT_QUESTION_KIND, version: 1, schema: chatQuestionSchema, Component: ChatQuestionMessage,
  });
  const removeQuestionTransformer = client.addTimelineTransformer({
    id: "board-question-message", query: { itemType: "assistant_message" },
    transform: ({ item, phase }) => chatQuestionItem(item.text, phase),
  });
  const removeReplyRenderer = client.addTimelineRenderer({
    kind: BOARD_REPLY_KIND, version: 1, schema: boardReplyMessageSchema, Component: BoardReplyMessageView,
  });
  return () => {
    removeReplyRenderer();
    removeQuestionTransformer();
    removeQuestionRenderer();
    removePhotoTransformer();
    removePhotoRenderer();
    removeSidebarItem();
    removeWorkspaceControls();
    removeScreen();
  };
}
