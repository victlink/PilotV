import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ChangeEvent,
  ClipboardEvent,
  FormEvent,
  KeyboardEvent,
  MouseEvent,
  ReactNode,
  RefObject,
} from "react";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleGauge,
  Gauge,
  HelpCircle,
  ListChecks,
  Loader2,
  File,
  Folder,
  Plus,
  Play,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  type LucideIcon,
} from "lucide-react";
import { useFloatingPanel } from "../../ui/useFloatingPanel";
import type { ContextTarget } from '../../chat-context/ContextPanel';
import type {
  ChatRunMode,
  PendingPermissionRequest,
  PermissionMode,
} from "../types/types";
import { MAX_ATTACHMENTS_ERROR_KEY } from "../hooks/useChatComposerState";
import PermissionRequestsBanner from "./subcomponents/PermissionRequestsBanner";
import ComposerAttachments from "./subcomponents/ComposerAttachments";
import CommandMenu from "./subcomponents/CommandMenu";
import { cn } from "../../../lib/utils.js";
import type { ContentReference } from "../../../types/contentReference";
import { partitionContentReferences } from "../../../types/assistantReplyReference";
import { authenticatedFetch } from "../../../utils/api";
import type {
  ChatModelCatalogItem,
  ChatModelSelection,
} from "../hooks/useChatProviderState";
import type { Project } from "../../../types/app";
import ReplyQuoteChip from "./ReplyQuoteChip";
import WorkspacePickerBar from "./WorkspacePickerBar";
import { getComposerPrimaryAction } from "../utils/composerPrimaryAction";
import { useModelMenuLayout } from "../hooks/useModelMenuLayout";
import DocumentReferenceChip from "./subcomponents/DocumentReferenceChip";
import {
  buildExplicitSelection,
  capabilityValues,
  readFiniteNumber,
  modelSelectionId,
  paramsFromSelection,
  preserveParamsForModel,
  sameCapabilityValue,
  speedOptionValues,
} from "../utils/modelCapabilityOptions";
import type { ProjectAgentModel, ProjectTeamAgent } from "../../../lib/projectTeam";
import { agentRoleLabelKey } from "./agentRoleLabel";
import { resolveAgentModelScope, toAgentModel } from "./agentModelScope";

interface MentionableFile {
  id?: string;
  name: string;
  path: string;
  relativePath?: string;
  kind?: "file" | "directory";
  size?: number;
  matches?: Array<{ field: string; start: number; end: number }>;
}

interface SlashCommand {
  name: string;
  description?: string;
  namespace?: string;
  path?: string;
  type?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

type ComposerSkill = {
  slug: string;
  name: string;
  description?: string;
  command?: string;
};

export type ComposerProps = {
  input: string;
  placeholder: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  inputHighlightRef: RefObject<HTMLDivElement | null>;
  renderInputWithMentions: (text: string) => ReactNode;
  onInputChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  onTextareaClick: (event: MouseEvent<HTMLTextAreaElement>) => void;
  onTextareaKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onTextareaPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onTextareaScrollSync: (target: HTMLTextAreaElement) => void;
  onTextareaInput: (event: FormEvent<HTMLTextAreaElement>) => void;
  onInputFocusChange?: (focused: boolean) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onAbortSession: () => void;
  /** 自动推进：每轮完成后由指挥（或当前 Agent）检查目标，未达成继续推进。 */
  autoDrive?: boolean;
  /** 不传则不渲染开关（保持旧调用方零改动）。 */
  onAutoDriveChange?: (next: boolean) => void;
  openImagePicker: () => void;
  onAddAttachmentFiles: (files: File[]) => void;
  attachedImages: File[];
  onRemoveImage: (index: number) => void;
  onRetryImage: (file: File) => void;
  documentReferences: ContentReference[];
  onRemoveDocumentReference: (id: string) => void;
  onOpenDocumentReference?: (filePath: string) => void;
  uploadingImages: Map<File, number>;
  hasPendingAttachments?: boolean;
  imageErrors: Map<File | string, string>;

  showFileDropdown: boolean;
  fileMentionQuery: string;
  filteredFiles: MentionableFile[];
  selectedFileIndex: number;
  isLoadingFiles: boolean;
  fileListError: string | null;
  hasMoreFiles: boolean;
  onLoadMoreFiles: () => void;
  onSelectFile: (file: MentionableFile) => void;
  selectedFileMentions: MentionableFile[];
  onRemoveFileMention: (path: string) => void;
  selectedSkills: ComposerSkill[];
  onSelectSkill: (skill: ComposerSkill) => void;
  onRemoveSkill: (slug: string, command?: string) => void;
  selectedCommands: SlashCommand[];
  onRemoveCommand: (name: string) => void;

  filteredCommands: SlashCommand[];
  commandQuery: string;
  selectedCommandIndex: number;
  onCommandSelect: (
    command: SlashCommand,
    index: number,
    isHover: boolean,
  ) => void;
  onCloseCommandMenu: () => void;
  isCommandMenuOpen: boolean;
  frequentCommands: SlashCommand[];

  onToggleCommandMenu: () => void;
  onInsertSlash: () => void;
  getRootProps: (...args: unknown[]) => Record<string, unknown>;
  getInputProps: (...args: unknown[]) => Record<string, unknown>;
  isDragActive: boolean;

  isLoading: boolean;
  canAbortSession: boolean;
  isAbortPending?: boolean;
  isInputQueuePaused?: boolean;
  onResumeInputQueue?: () => void;
  isSubmitPending?: boolean;
  tokenBudget?: Record<string, unknown> | null;
  contextTarget?: ContextTarget;
  modelCatalog: ChatModelCatalogItem[];
  modelSelection: ChatModelSelection | null;
  isModelCatalogLoading?: boolean;
  isModelSelectionReady?: boolean;
  isPermissionModeReady?: boolean;
  permissionModeError?: string | null;
  onRetryPermissionMode?: () => void;
  canSubmitWithoutModel?: boolean;
  modelCatalogError?: string | null;
  projectKey: string;
  agents?: ProjectTeamAgent[];
  selectedAgentId?: string | null;
  onAgentSelectionChange?: (agentId: string | null) => void;
  /**
   * 修改某个项目成员的专属模型。
   *
   * 传 null 表示让该成员重新「跟随会话模型」。这个回调只在选中了某个成员时
   * 才会被调用——否则模型菜单改的是会话默认模型，不经过这里。
   */
  onAgentModelChange?: (agentId: string, model: ProjectAgentModel | null) => void;
  /**
   * 显式「请求审查」的目标成员。
   *
   * 只有存在启用的审查员时才非空；成员身份用稳定的 `agentId` 传给后端，
   * 前端不自己决定谁来审。传 null 时不渲染这个按钮。
   */
  reviewRequestTarget?: { reviewerId: string; reviewerName: string } | null;
  onRequestReview?: () => void;
  isReviewPending?: boolean;
  onModelSelectionChange: (selection: ChatModelSelection) => void;

  pendingPermissionRequests: PendingPermissionRequest[];
  handlePermissionDecision: (
    requestIds: string | string[],
    decision: {
      allow?: boolean;
      message?: string;
      rememberEntry?: string | null;
      updatedInput?: unknown;
    },
  ) => void;
  handleGrantToolPermission: (suggestion: {
    entry: string;
    toolName: string;
  }) => { success: boolean };
  permissionMode: PermissionMode;
  onPermissionModeChange: (mode: PermissionMode) => void;
  runMode: ChatRunMode;
  onRunModeChange: (mode: ChatRunMode) => void;
  onPlanExecutionApproved?: () => void;

  sendByCtrlEnter?: boolean;

  chromeless?: boolean;
  compact?: boolean;
  showWorkspacePicker?: boolean;
  workspaceProjects?: Project[];
  workspaceSelectedProject?: Project | null;
  onSelectWorkspaceProject?: (project: Project) => void;
  onSelectWorkspaceNone?: () => void;
  onCreateWorkspaceProject?: () => void;
  queueTray?: ReactNode;
};

type ContextStatus = {
  known: boolean;
  used: number;
  total: number;
  displayTotal: number;
  percent: number;
  percentLabel: string;
  usedLabel: string;
  totalLabel: string;
  state: "ok" | "warning" | "blocking" | "unknown";
  tone: "normal" | "amber" | "red" | "unknown";
};

type PermissionModeOption = {
  mode: PermissionMode;
  Icon: LucideIcon;
  labelKey: string;
  defaultLabel: string;
  descriptionKey: string;
  defaultDescription: string;
};

function DefaultPermissionIcon({
  className,
  strokeWidth = 1.8,
}: {
  className?: string;
  strokeWidth?: number;
}) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={strokeWidth}
    >
      <path d="M4 17h16" />
      <path d="M6 17V9a6 6 0 0 1 12 0v8" />
      <path d="M9 21h6" />
    </svg>
  );
}

const PERMISSION_MODE_OPTIONS: PermissionModeOption[] = [
  {
    mode: "default",
    Icon: DefaultPermissionIcon as LucideIcon,
    labelKey: "input.permissions.default",
    defaultLabel: "Default Permissions",
    descriptionKey: "input.permissions.defaultDescription",
    defaultDescription: "Ask before risky operations",
  },
  {
    mode: "bypassPermissions",
    Icon: ShieldAlert,
    labelKey: "input.permissions.bypassPermissions",
    defaultLabel: "Full Access",
    descriptionKey: "input.permissions.bypassPermissionsDescription",
    defaultDescription: "Skip confirmations and allow full access",
  },
];


const COMPOSER_RUN_MODE_OPTIONS: Array<{
  mode: Extract<ChatRunMode, "plan" | "ask">;
  Icon: LucideIcon;
  labelKey: string;
  defaultLabel: string;
  descriptionKey: string;
  defaultDescription: string;
}> = [
  {
    mode: "plan",
    Icon: ListChecks,
    labelKey: "input.runModes.plan",
    defaultLabel: "Plan",
    descriptionKey: "input.runModes.planDescription",
    defaultDescription: "Generate a plan first, then execute after confirmation",
  },
  {
    mode: "ask",
    Icon: HelpCircle,
    labelKey: "input.runModes.ask",
    defaultLabel: "Ask",
    descriptionKey: "input.runModes.askDescription",
    defaultDescription: "Only answer questions without modifying files",
  },
];

const BLOCKING_PERMISSION_TOOLS = new Set([
  "AskUserQuestion",
  "ExitPlanMode",
  "ExitPlanModeV2",
  "exit_plan_mode",
]);

function renderMatchHighlights(text: string, query: string): ReactNode {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) return text;

  const source = text.toLocaleLowerCase();
  const needle = normalizedQuery.toLocaleLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let matchIndex = source.indexOf(needle);

  while (matchIndex !== -1) {
    if (matchIndex > cursor) {
      parts.push(text.slice(cursor, matchIndex));
    }
    const matchEnd = matchIndex + normalizedQuery.length;
    parts.push(
      <mark
        key={`${matchIndex}-${matchEnd}`}
        className="rounded-[3px] bg-[var(--pd-accent-soft,#e6e1ff)] px-0.5 py-px font-[750] text-[var(--pd-accent-strong,#4e46b7)]"
      >
        {text.slice(matchIndex, matchEnd)}
      </mark>,
    );
    cursor = matchEnd;
    matchIndex = source.indexOf(needle, cursor);
  }

  if (cursor === 0) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

function readNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function formatTokenCount(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`;
  }
  return value.toLocaleString();
}

function formatContextPercentLabel(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) {
    return "0%";
  }
  if (percent > 100) {
    return "100%+";
  }
  return `${percent}%`;
}

export function getContextStatus(tokenBudget?: Record<string, unknown> | null): ContextStatus {
  // `used` is the resolved provider/calibrated count that drives compaction.
  // Keep displayUsed only as a fallback for older persisted gateway events.
  const used = readNumber(tokenBudget?.used) ?? readNumber(tokenBudget?.displayUsed) ?? 0;
  const total = readNumber(tokenBudget?.total) ?? 0;
  const effectiveTotal = readNumber(tokenBudget?.effectiveTotal);
  const budgetTotal = effectiveTotal && effectiveTotal > 0 ? effectiveTotal : total;
  const visibleTotal = total > 0 ? total : budgetTotal;
  if (budgetTotal <= 0) {
    return {
      known: false,
      used: 0,
      total: 0,
      displayTotal: 0,
      percent: 0,
      percentLabel: "0%",
      usedLabel: "--",
      totalLabel: "--",
      state: "unknown",
      tone: "unknown",
    };
  }

  // Policy severity still follows the effective request budget, while the
  // visible denominator shows the full model context window when available.
  const percent = Math.max(0, Math.round((used / budgetTotal) * 100));
  const snapshotState = typeof tokenBudget?.state === "string" ? tokenBudget.state : null;
  const tone = snapshotState === "blocking"
    ? "red"
    : snapshotState === "warning"
      ? "amber"
      : percent >= 95
        ? "red"
        : percent >= 80
          ? "amber"
          : "normal";
  return {
    known: true,
    used,
    total,
    displayTotal: visibleTotal,
    percent,
    percentLabel: formatContextPercentLabel(percent),
    usedLabel: formatTokenCount(used),
    totalLabel: formatTokenCount(visibleTotal),
    state: snapshotState === "blocking" || snapshotState === "warning" ? snapshotState : "ok",
    tone,
  };
}

function CapabilityOptionList({
  values,
  labels,
  currentValue,
  onSelect,
}: {
  values: number[];
  labels: Map<number, string>;
  currentValue: number | undefined;
  onSelect: (value: number) => void;
}) {
  return (
    <div className="grid">
      {values.map((value) => {
        const selected = sameCapabilityValue(currentValue, value);
        return (
          <button
            key={value}
            type="button"
            aria-pressed={selected}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onSelect(value)}
            className={cn(
              "grid h-[22px] grid-cols-[1fr_14px] items-center rounded-md border border-transparent px-[7px] text-left text-[11px] text-[#595b67] transition-colors hover:border-[var(--pd-accent-border,#e4e0fb)] hover:bg-[var(--pd-accent-hover,#f7f6ff)] hover:text-[var(--pd-accent-strong,#4742a9)] dark:text-neutral-300 dark:hover:border-[var(--pd-accent-border,#5b21b6)] dark:hover:bg-[var(--pd-accent-hover,#2e1065)] dark:hover:text-[var(--pd-accent-strong,#ddd6fe)]",
              selected
                ? "border-[var(--pd-accent-border,#d6d1ff)] bg-[var(--pd-accent-selected,#eeecff)] font-[650] text-[var(--pd-accent-strong,#393393)] hover:border-[var(--pd-accent-border,#d6d1ff)] hover:bg-[var(--pd-accent-selected,#eeecff)] dark:border-[var(--pd-accent-border,#6d28d9)] dark:bg-[var(--pd-accent-selected,#2e1065)] dark:text-[var(--pd-accent-strong,#ddd6fe)]"
                : "",
            )}
          >
            <span>{labels.get(value) ?? String(value)}</span>
            {selected ? (
              <Check className="h-[9px] w-[9px]" strokeWidth={2} />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

const EXECUTOR_UNDERLYING_MODELS: Record<string, Array<{ id: string; label: string }>> = {
  opencode: [
    { id: "", label: "默认（跟随执行器/策略）" },
    { id: "omlx/Qwen4", label: "omlx/Qwen4（本地 oMLX）" },
    { id: "omlx/Qwen3.8-27B", label: "omlx/Qwen3.8-27B（本地 oMLX）" },
    { id: "minimax-cn/MiniMax-M3.1-Flash", label: "minimax-cn/MiniMax-M3.1-Flash" },
  ],
  workbuddy: [
    { id: "", label: "默认（跟随执行器/策略）" },
    { id: "custom-local:Qwen4", label: "custom-local:Qwen4（本地 oMLX）" },
    { id: "custom-local:Qwen3.8-27B", label: "custom-local:Qwen3.8-27B（本地 oMLX）" },
    { id: "minimax-m3.1-flash", label: "minimax-m3.1-flash" },
    { id: "custom-local:MiniMax-M3.1-Flash", label: "custom-local:MiniMax-M3.1-Flash" },
  ],
  doubao: [
    { id: "", label: "默认（跟随执行器/策略）" },
    { id: "doubao-1.5-pro-256k", label: "Doubao 1.5 Pro 256K" },
    { id: "doubao-1.5-pro", label: "Doubao 1.5 Pro" },
    { id: "doubao-1.5-lite-128k", label: "Doubao 1.5 Lite 128K" },
    { id: "doubao-1.5-lite", label: "Doubao 1.5 Lite" },
  ],
};

function isExecutorModel(item: ChatModelCatalogItem): boolean {
  return item.provider === "local-executor" && (item.model === "opencode" || item.model === "workbuddy" || item.model === "doubao");
}

function executorBaseModel(model: string): "opencode" | "workbuddy" | "doubao" | null {
  const base = model.split("::")[0];
  return base === "opencode" || base === "workbuddy" || base === "doubao" ? base : null;
}

function executorUnderlyingModel(model: string): string {
  const idx = model.indexOf("::");
  return idx >= 0 ? model.slice(idx + 2) : "";
}

export default function Composer({
  input,
  placeholder,
  textareaRef,
  inputHighlightRef,
  renderInputWithMentions,
  onInputChange,
  onTextareaClick,
  onTextareaKeyDown,
  onTextareaPaste,
  onTextareaScrollSync,
  onTextareaInput,
  onInputFocusChange,
  onSubmit,
  onAbortSession,
  autoDrive = false,
  onAutoDriveChange,
  openImagePicker,
  onAddAttachmentFiles,
  attachedImages,
  onRemoveImage,
  onRetryImage,
  documentReferences,
  onRemoveDocumentReference,
  onOpenDocumentReference,
  uploadingImages,
  hasPendingAttachments = false,
  imageErrors,
  showFileDropdown,
  fileMentionQuery,
  filteredFiles,
  selectedFileIndex,
  isLoadingFiles,
  fileListError,
  hasMoreFiles,
  onLoadMoreFiles,
  onSelectFile,
  selectedFileMentions,
  onRemoveFileMention,
  selectedSkills,
  onSelectSkill,
  onRemoveSkill,
  selectedCommands,
  onRemoveCommand,
  filteredCommands,
  commandQuery,
  selectedCommandIndex,
  onCommandSelect,
  onCloseCommandMenu,
  isCommandMenuOpen,
  frequentCommands,
  onToggleCommandMenu: _onToggleCommandMenu,
  getRootProps,
  getInputProps,
  isDragActive,
  isLoading,
  canAbortSession,
  isAbortPending = false,
  isInputQueuePaused = false,
  onResumeInputQueue,
  isSubmitPending = false,
  modelCatalog,
  modelSelection,
  isModelCatalogLoading = false,
  isModelSelectionReady = true,
  isPermissionModeReady = true,
  permissionModeError,
  onRetryPermissionMode,
  canSubmitWithoutModel = false,
  modelCatalogError,
  projectKey,
  agents = [],
  selectedAgentId = null,
  onAgentSelectionChange,
  onAgentModelChange,
  reviewRequestTarget = null,
  onRequestReview,
  isReviewPending = false,
  onModelSelectionChange,
  pendingPermissionRequests,
  handlePermissionDecision,
  handleGrantToolPermission,
  permissionMode,
  onPermissionModeChange,
  runMode,
  onRunModeChange,
  onPlanExecutionApproved,
  chromeless = false,
  compact = false,
  showWorkspacePicker = false,
  workspaceProjects = [],
  workspaceSelectedProject = null,
  onSelectWorkspaceProject,
  onSelectWorkspaceNone,
  onCreateWorkspaceProject,
  queueTray,
}: ComposerProps) {
  const { t } = useTranslation(["chat", "projectTeam"]);
  const reasoningLabels = useMemo(() => new Map<number, string>([
    [0, t("input.models.reasoningLevels.off", { defaultValue: "Off" }) as string],
    [0.2, t("input.models.reasoningLevels.light", { defaultValue: "Light" }) as string],
    [0.4, t("input.models.reasoningLevels.low", { defaultValue: "Low" }) as string],
    [0.6, t("input.models.reasoningLevels.medium", { defaultValue: "Medium" }) as string],
    [0.8, t("input.models.reasoningLevels.high", { defaultValue: "High" }) as string],
    [0.9, t("input.models.reasoningLevels.xhigh", { defaultValue: "Xhigh" }) as string],
    [1, t("input.models.reasoningLevels.max", { defaultValue: "Max" }) as string],
  ]), [t]);
  const reasoningMenuLabels = useMemo(() => new Map<number, string>([
    [0.4, t("input.models.reasoningMenuLevels.low", { defaultValue: "Low" }) as string],
    [0.6, t("input.models.reasoningMenuLevels.medium", { defaultValue: "Medium" }) as string],
    [0.8, t("input.models.reasoningMenuLevels.high", { defaultValue: "High" }) as string],
    [0.9, t("input.models.reasoningMenuLevels.xhigh", { defaultValue: "Xhigh" }) as string],
    [1, t("input.models.reasoningMenuLevels.max", { defaultValue: "Max" }) as string],
  ]), [t]);
  const speedLabels = useMemo(() => new Map<number, string>([
    [0, t("input.models.speedLevels.standard", { defaultValue: "Standard" }) as string],
    [1, t("input.models.speedLevels.fast", { defaultValue: "Fast" }) as string],
  ]), [t]);
  const [isPermissionMenuOpen, setIsPermissionMenuOpen] = useState(false);
  const [isAddMenuOpen, setIsAddMenuOpen] = useState(false);
  const [isModelMenuOpen, setIsModelMenuOpen] = useState(false);
  const [isAgentMenuOpen, setIsAgentMenuOpen] = useState(false);
  const [isReasoningMenuOpen, setIsReasoningMenuOpen] = useState(false);
  const [advancedModelId, setAdvancedModelId] = useState<string | null>(null);
  const [modelQuery, setModelQuery] = useState("");
  const [skillQuery, setSkillQuery] = useState("");
  const [skills, setSkills] = useState<ComposerSkill[]>([]);
  const [isSkillsLoading, setIsSkillsLoading] = useState(false);
  const directoryInputRef = useRef<HTMLInputElement>(null);
  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const permissionTriggerRef = useRef<HTMLButtonElement>(null);
  const agentTriggerRef = useRef<HTMLButtonElement>(null);
  const reasoningTriggerRef = useRef<HTMLButtonElement>(null);
  const addMenu = useFloatingPanel(isAddMenuOpen, addTriggerRef, () => setIsAddMenuOpen(false), { matchComposer: true });
  const permissionMenu = useFloatingPanel(isPermissionMenuOpen, permissionTriggerRef, () => setIsPermissionMenuOpen(false), { width: 220 });
  const reasoningMenu = useFloatingPanel(isReasoningMenuOpen, reasoningTriggerRef, () => setIsReasoningMenuOpen(false), { width: 200, maxHeight: 260 });
  const agentMenu = useFloatingPanel(isAgentMenuOpen, agentTriggerRef, () => setIsAgentMenuOpen(false), { width: 240, maxHeight: 320 });
  const fileMenu = useFloatingPanel(showFileDropdown, textareaRef, undefined, { matchComposer: true, maxHeight: 320 });
  const permissionSelectorDisabled = runMode === "plan";
  const [workspaceMenuForceOpen, setWorkspaceMenuForceOpen] = useState(false);

  useEffect(() => {
    if (permissionSelectorDisabled) {
      setIsPermissionMenuOpen(false);
    }
  }, [permissionSelectorDisabled]);

  useEffect(() => {
    if (!isAddMenuOpen || !projectKey) return;
    const abortController = new AbortController();
    setIsSkillsLoading(true);
    authenticatedFetch("/api/skills/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectKey,
        query: skillQuery || undefined,
        scope: "all",
        limit: 50,
      }),
      signal: abortController.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("Failed to load skills");
        const data = await response.json();
        setSkills(Array.isArray(data?.items) ? data.items : []);
      })
      .catch((error) => {
        if ((error as { name?: string })?.name !== "AbortError") setSkills([]);
      })
      .finally(() => {
        if (!abortController.signal.aborted) setIsSkillsLoading(false);
      });
    return () => abortController.abort();
  }, [isAddMenuOpen, projectKey, skillQuery]);

  const hasBlockingPermissionPanel = pendingPermissionRequests.some((request) =>
    BLOCKING_PERMISSION_TOOLS.has(request.toolName),
  );

  const { fileReferences, replyQuotes } = useMemo(
    () => partitionContentReferences(documentReferences),
    [documentReferences],
  );
  const hasDraftContent =
    input.trim().length > 0 ||
    attachedImages.length > 0 ||
    documentReferences.length > 0 ||
    selectedFileMentions.length > 0 ||
    selectedSkills.length > 0 ||
    selectedCommands.length > 0;
  const selectedFileMentionPaths = useMemo(
    () => new Set(selectedFileMentions.map((mention) => mention.path)),
    [selectedFileMentions],
  );
  const selectedSkillKeys = useMemo(
    () =>
      new Set(
        selectedSkills.map(
          (skill) => `${skill.slug}\u0000${skill.command || ""}`,
        ),
      ),
    [selectedSkills],
  );
  const hasUploadingImages = [...uploadingImages.values()].some((percent) => percent < 100);
  const attachmentLimitError = imageErrors.get(MAX_ATTACHMENTS_ERROR_KEY);
  const modelBlocksSubmission = !isModelSelectionReady && !canSubmitWithoutModel;
  const disabled = !hasDraftContent || isSubmitPending || hasPendingAttachments || hasUploadingImages || modelBlocksSubmission || !isPermissionModeReady;
  const primaryAction = getComposerPrimaryAction({
    isLoading,
    isInputQueuePaused,
    hasDraftContent,
  });
  const sendTitle =
    hasUploadingImages
      ? (t("input.uploading", { defaultValue: "Uploading…" }) as string)
      : isSubmitPending
      ? (t("input.sending", { defaultValue: "Sending..." }) as string)
      : primaryAction === "resume"
        ? (t("inputQueue.resume", { defaultValue: "Continue" }) as string)
        : isLoading
          ? (t("input.queueSend", { defaultValue: "Queue message" }) as string)
          : (t("input.send", { defaultValue: "Send" }) as string);
  // The composer's context gauge was removed: context usage now lives only in
  // the header stats, next to the task button. `getContextStatus` stays as a
  // pure exported helper for callers/tests that still need the calculation.
  const selectedPermissionOption =
    PERMISSION_MODE_OPTIONS.find((option) => option.mode === permissionMode) ||
    PERMISSION_MODE_OPTIONS[0];
  const SelectedPermissionIcon = selectedPermissionOption.Icon;
  const selectedPermissionLabel = t(selectedPermissionOption.labelKey, {
    defaultValue: selectedPermissionOption.defaultLabel,
  }) as string;
  const selectedModelId = modelSelectionId(modelSelection);
  const selectedModel = modelCatalog.find(
    (item) => item.id === selectedModelId,
  );
  const selectedReasoning = modelSelection?.mode === "model" ? modelSelection.reasoning : undefined;
  const selectedReasoningLabel = selectedModel?.capabilities.reasoning
    ? capabilityValues(selectedModel.capabilities.reasoning).some(value => sameCapabilityValue(selectedReasoning, value))
      ? reasoningLabels.get(selectedReasoning!)
      : null
    : null;
  const selectedAgent = agents.find((agent) => agent.id === selectedAgentId) || null;
  // The trigger shows the current pick; without a pick it falls back to the
  // default agent, exactly like the old native <select> did.
  const selectedAgentLabel = selectedAgent?.name || (t("input.agents.default", { defaultValue: "Default agent" }) as string);
  /**
   * The agent role is shown next to the agent name so the members of a project
   * team can be told apart. The role names live in the `projectTeam` namespace.
   */
  const agentRoleLabels = useMemo(() => {
    const labels = new Map<string, string>();
    for (const agent of agents) {
      const roleKey = agentRoleLabelKey(agent.role);
      const roleLabel = roleKey ? (t(roleKey, { defaultValue: "" }) as string) : "";
      if (roleLabel) labels.set(agent.id, roleLabel);
    }
    return labels;
  }, [agents, t]);
  /**
   * The dropdown lists the default agent first, then every configured agent.
   * `id: null` means "no dedicated agent", which is what the session runs on
   * until the user picks one.
   */
  const agentMenuItems = useMemo(
    () => [
      {
        id: null as string | null,
        name: t("input.agents.default", { defaultValue: "Default agent" }) as string,
        roleLabel: "",
        modelLabel: "",
      },
      ...agents.map((agent) => ({
        id: agent.id as string | null,
        name: agent.name,
        roleLabel: agentRoleLabels.get(agent.id) || "",
        // 成员自己的模型显示在名字旁边，避免「所有成员看起来共用一个模型」。
        modelLabel: agent.model
          ? (modelCatalog.find((item) => item.provider === agent.model?.provider && item.model === agent.model?.model)?.displayName
            ?? agent.model.model)
          : "",
      })),
    ],
    [agents, agentRoleLabels, modelCatalog, t],
  );
  const selectedExecutorLabel = (() => {
    if (modelSelection?.mode !== "model" || modelSelection.provider !== "local-executor") return null;
    const base = executorBaseModel(modelSelection.model);
    if (!base) return null;
    const underlying = executorUnderlyingModel(modelSelection.model);
    const baseItem = modelCatalog.find((item) => item.provider === "local-executor" && item.model === base);
    const baseName = baseItem?.displayName || (base === "workbuddy" ? "WorkBuddy" : base === "doubao" ? "豆包" : "OpenCode");
    return underlying ? `${baseName} / ${underlying}` : baseName;
  })();
  const sessionModelLabel =
    modelSelection?.mode === "auto"
      ? (t("input.models.auto", { defaultValue: "Auto" }) as string)
      : selectedModel?.displayName ||
        selectedModel?.model || selectedExecutorLabel || (modelSelection?.mode === "model" ? modelSelection.model : "") ||
        (t("input.models.select", {
          defaultValue: "Select model",
        }) as string);
  /**
   * 模型作用域：选中项目成员时，模型菜单改的是「该成员的专属模型」，
   * 没选中成员时改的才是会话默认模型。这样每个成员可以配各自的模型，
   * 不会因为在某个成员下改了模型而把其它成员一起串改。
   */
  const modelScope = resolveAgentModelScope(agents, selectedAgentId);
  const agentOwnModelLabel = modelScope.scope === "agent" && modelScope.model
    ? (modelCatalog.find((item) => item.provider === modelScope.model?.provider && item.model === modelScope.model?.model)?.displayName
      ?? modelScope.model?.model
      ?? "")
    : "";
  const selectedModelLabel = modelScope.scope === "agent"
    ? (agentOwnModelLabel || sessionModelLabel)
    : sessionModelLabel;
  const modelScopeLabel = modelScope.scope === "agent"
    ? (modelScope.followsSession
      ? (t("input.models.agentFollowsSession", { defaultValue: "跟随会话" }) as string)
      : (t("input.models.agentOwnModel", { defaultValue: "专属" }) as string))
    : "";
  const normalizedModelQuery = modelQuery.trim().toLocaleLowerCase();
  const filteredModels = useMemo(
    () =>
      modelCatalog.filter(
        (item) =>
          !normalizedModelQuery ||
          `${item.displayName} ${item.provider} ${item.model}`
            .toLocaleLowerCase()
            .includes(normalizedModelQuery),
      ),
    [modelCatalog, normalizedModelQuery],
  );
  const modelGroups = useMemo(() => {
    const groups = new Map<string, ChatModelCatalogItem[]>();
    const autoModels: ChatModelCatalogItem[] = [];
    for (const item of filteredModels) {
      if (item.id === "router/auto") {
        autoModels.push(item);
        continue;
      }
      const models = groups.get(item.provider) ?? [];
      models.push(item);
      groups.set(item.provider, models);
    }
    return [
      ...(autoModels.length ? [{ provider: null, models: autoModels }] : []),
      ...Array.from(groups, ([provider, models]) => ({ provider, models })),
    ];
  }, [filteredModels]);
  /**
   * 项目成员的专属模型必须是一个具体的 provider/model，没有「自动」这一档，
   * 所以选中成员时把自动分组藏掉，避免用户以为自己在给成员选「自动」。
   */
  const visibleModelGroups = useMemo(
    () => (modelScope.scope === "agent"
      ? modelGroups.filter((group) => group.provider !== null)
      : modelGroups),
    [modelGroups, modelScope.scope],
  );
  const advancedModel =
    modelCatalog.find((item) => item.id === advancedModelId) || null;
  const modelMenuVisible = isModelMenuOpen && Boolean(isModelCatalogLoading || modelCatalog.length > 0 || modelCatalogError);
  const modelMenu = useModelMenuLayout(modelMenuVisible, Boolean(advancedModel), () => {
    setIsModelMenuOpen(false);
    setAdvancedModelId(null);
  });
  useLayoutEffect(() => {
    if (!isModelMenuOpen) return;
    if (modelMenu.inline && advancedModel) {
      if (!modelMenu.advancedRef.current?.contains(document.activeElement)) {
        modelMenu.advancedRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
      }
    } else if (!advancedModel && document.activeElement === document.body) {
      modelMenu.menuRef.current?.querySelector<HTMLInputElement>('input')?.focus();
    }
  }, [isModelMenuOpen, advancedModel, modelMenu.inline]);
  const advancedParams = paramsFromSelection(
    modelSelection,
    advancedModel?.id,
  );
  const updateModelParams = (
    item: ChatModelCatalogItem,
    patch: {
      reasoning?: number;
      speed?: number;
    },
  ) => {
    onModelSelectionChange(
      buildExplicitSelection(item, {
        ...preserveParamsForModel(item, modelSelection),
        ...patch,
      }),
    );
  };

  const selectReasoning = (item: ChatModelCatalogItem, reasoning?: number) => {
    updateModelParams(item, { reasoning });
    setIsModelMenuOpen(false);
    setAdvancedModelId(null);
    modelMenu.triggerRef.current?.focus();
  };

  /**
   * Right-side reasoning-strength control. It edits the same `reasoning`
   * parameter the model menu's advanced panel used to own, so both stay in
   * sync through `onModelSelectionChange`. When the selected model has no
   * reasoning capability the trigger stays visible as a disabled hint.
   */
  const reasoningCapability = selectedModel?.capabilities.reasoning;
  const reasoningOptionValues = reasoningCapability ? capabilityValues(reasoningCapability) : [];
  const sessionReasoning =
    modelSelection?.mode === "model" ? readFiniteNumber(modelSelection.reasoning) : undefined;
  const effectiveReasoning =
    sessionReasoning !== undefined &&
    reasoningOptionValues.some((value) => sameCapabilityValue(sessionReasoning, value))
      ? sessionReasoning
      : undefined;
  const reasoningTriggerLabel =
    reasoningLabels.get(effectiveReasoning!) ??
    (t("input.models.reasoningLevels.default", { defaultValue: "Default" }) as string);
  const handleReasoningSelect = (reasoning?: number) => {
    if (selectedModel) {
      updateModelParams(selectedModel, { reasoning });
    } else if (modelSelection?.mode === "model") {
      // The selection can name a model the catalog has not (or no longer)
      // lists; write the parameter back onto that explicit selection.
      onModelSelectionChange(
        buildExplicitSelection(modelSelection, {
          ...(reasoning !== undefined ? { reasoning } : {}),
        }),
      );
    } else {
      return;
    }
    setIsReasoningMenuOpen(false);
    reasoningTriggerRef.current?.focus();
  };

  return (
    <div
      className={cn(
        "pd-composer-surround min-w-0 shrink-0",
        chromeless ? "" : compact ? "bg-white px-3 pb-3 pt-2 dark:bg-neutral-950" : "bg-white px-6 pb-6 pt-3 dark:bg-neutral-950",
      )}
    >
      <div className={cn("min-w-0", chromeless ? "" : "mx-auto max-w-[860px]")}>
        {queueTray}
        {permissionModeError ? (
          <div role="alert" className="mb-3 text-sm text-red-600">
            {t('input.permissions.saveFailed', { defaultValue: 'Unable to load or save permissions. Please retry before sending.' })}
            <button type="button" className="ml-2 underline" onClick={onRetryPermissionMode}>
              {t('input.permissions.retry', { defaultValue: 'Retry' })}
            </button>
          </div>
        ) : null}
        <PermissionRequestsBanner
          pendingPermissionRequests={pendingPermissionRequests}
          handlePermissionDecision={handlePermissionDecision}
          handleGrantToolPermission={handleGrantToolPermission}
          onPlanExecutionApproved={onPlanExecutionApproved}
        />

        {!hasBlockingPermissionPanel ? (
          <form
            onSubmit={(event) => {
              if (modelBlocksSubmission || !isPermissionModeReady) { event.preventDefault(); return; }
              if (showWorkspacePicker && !workspaceSelectedProject) {
                event.preventDefault();
                setWorkspaceMenuForceOpen(true);
                return;
              }
              onSubmit(event);
            }}
            className={cn(
              "pd-composer-container relative",
              compact && "pd-composer-compact",
            )}
          >
            {attachedImages.length > 0 || fileReferences.length > 0 ? (
              <div className="pd-composer-attachment-panel mb-2 overflow-hidden rounded-lg border border-neutral-200 bg-neutral-50 p-2 dark:border-neutral-800 dark:bg-neutral-900">
                <div className="flex flex-wrap gap-2">
                  {fileReferences.map((reference) => (
                    <DocumentReferenceChip
                      key={reference.id}
                      reference={reference}
                      className="pd-composer-reference-chip sm:max-w-[520px]"
                      removeLabel={
                        t("documentReferences.remove", {
                          defaultValue: "Remove reference",
                        }) as string
                      }
                      openLabel={
                        t("documentReferences.open", {
                          name: reference.source.fileName,
                          defaultValue: "Open {{name}}",
                        }) as string
                      }
                      onOpen={
                        onOpenDocumentReference
                          ? () =>
                              onOpenDocumentReference(
                                reference.source.relativePath,
                              )
                          : undefined
                      }
                      onRemove={() => onRemoveDocumentReference(reference.id)}
                    />
                  ))}
                  {attachedImages.length > 0 && <ComposerAttachments files={attachedImages}
                    uploading={uploadingImages} errors={imageErrors} onRemove={onRemoveImage} onRetry={onRetryImage} />}
                </div>
                {attachmentLimitError ? (
                  <div className="mt-2 text-xs text-amber-600 dark:text-amber-300">
                    {attachmentLimitError}
                  </div>
                ) : null}
              </div>
            ) : null}

            {showFileDropdown ? createPortal(
              <div ref={fileMenu.panelRef} style={fileMenu.style} className="shadow-black/10 flex flex-col overflow-hidden rounded-xl border border-[var(--pd-accent-border,#ddd6fe)] bg-white p-2 shadow-xl dark:border-[var(--pd-accent-border,#4c1d95)] dark:bg-neutral-900">
                <div className="flex items-center justify-between px-2 pb-2 pt-1">
                  <span className="text-[12px] font-bold text-neutral-900 dark:text-neutral-100">
                    {t("input.projectFiles", { defaultValue: "Reference project content" })}
                  </span>
                  <span className="text-[11px] text-[#777987] dark:text-[#a9aab4]">
                    {t("input.projectFilesCount", { count: filteredFiles.length, defaultValue: `${filteredFiles.length} items` })}
                  </span>
                </div>
                <div
                  role="listbox"
                  aria-label={
                    t("input.projectFilesAriaLabel", {
                      defaultValue: "Project content available to reference",
                    }) as string
                  }
                  className="grid max-h-[238px] min-h-0 gap-px overflow-y-auto [scrollbar-color:#c8c5d5_transparent] [scrollbar-width:thin]"
                  onScroll={(event) => {
                    const target = event.currentTarget;
                    if (
                      hasMoreFiles &&
                      !isLoadingFiles &&
                      target.scrollHeight -
                        target.scrollTop -
                        target.clientHeight <
                        40
                    ) {
                      onLoadMoreFiles();
                    }
                  }}
                >
                  {fileListError ? (
                    <div className="px-4 py-6 text-center text-[12px] text-red-500">
                      {fileListError}
                    </div>
                  ) : isLoadingFiles && filteredFiles.length === 0 ? (
                    <div className="flex items-center justify-center gap-2 px-4 py-6 text-[12px] text-[var(--pd-muted,#687080)]">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      {t("input.projectFilesLoading", {
                        defaultValue: "Loading project files…",
                      })}
                    </div>
                  ) : filteredFiles.length === 0 ? (
                    <div className="px-4 py-6 text-center text-[12px] text-[var(--pd-muted,#687080)]">
                      {t("input.projectFilesEmpty", {
                        defaultValue: "No matching project content",
                      })}
                    </div>
                  ) : (
                    <>
                      {filteredFiles.map((file, index) => {
                        const EntryIcon =
                          file.kind === "directory" ? Folder : File;
                        const isSelectedMention = selectedFileMentionPaths.has(
                          file.path,
                        );
                        const isActive =
                          isSelectedMention || index === selectedFileIndex;
                        return (
                          <button
                            key={file.id || file.path}
                            type="button"
                            role="option"
                            aria-selected={isSelectedMention}
                            className={cn(
                              "grid min-h-12 w-full cursor-pointer grid-cols-[18px_minmax(0,1fr)] items-center gap-2 rounded-lg border-0 bg-transparent px-2.5 py-[5px] text-left text-neutral-700 transition-colors hover:bg-[var(--pd-accent-hover,#f7f6ff)] hover:text-[var(--pd-accent-strong,#393393)] dark:text-neutral-200 dark:hover:bg-[var(--pd-accent-hover,#2e1065)] dark:hover:text-[var(--pd-accent-strong,#ddd6fe)]",
                              isActive
                                ? "bg-[var(--pd-accent-selected,#eeecff)] text-[var(--pd-accent-strong,#393393)] hover:bg-[var(--pd-accent-selected,#eeecff)] dark:bg-[var(--pd-accent-selected,#2e1065)] dark:text-[var(--pd-accent-strong,#ddd6fe)] dark:hover:bg-[var(--pd-accent-hover,#2e1065)]"
                                : "",
                            )}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => onSelectFile(file)}
                          >
                            <EntryIcon
                              className="h-4 w-4 shrink-0 text-current"
                              strokeWidth={1.8}
                            />
                            <strong className="min-w-0 truncate text-[12px] font-medium leading-[1.4] text-inherit">
                              {renderMatchHighlights(
                                file.name,
                                fileMentionQuery,
                              )}
                            </strong>
                          </button>
                        );
                      })}
                      {isLoadingFiles ? (
                        <div className="flex items-center justify-center gap-2 px-3 py-2 text-[11px] text-[var(--pd-muted,#687080)]">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          {t("input.projectFilesLoadingMore", {
                            defaultValue: "Load more…",
                          })}
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              </div>, document.body
            ) : null}

            <div
              {...getRootProps()}
              className={cn(
                "pd-composer-input-surface group relative z-10 rounded-xl border bg-white p-2 shadow-sm transition-colors",
                "border-neutral-200 focus-within:border-neutral-300",
                "dark:border-neutral-800 dark:bg-neutral-900 dark:focus-within:border-neutral-700",
                isDragActive &&
                  "border-dashed border-neutral-400 dark:border-neutral-500",
              )}
            >
              <input {...getInputProps()} />
              <input
                ref={directoryInputRef}
                type="file"
                multiple
                hidden
                {...({ webkitdirectory: "", directory: "" } as Record<
                  string,
                  string
                >)}
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files || []);
                  if (files.length > 0) onAddAttachmentFiles(files);
                  event.currentTarget.value = "";
                }}
              />

              {selectedFileMentions.length > 0 ||
              selectedSkills.length > 0 ||
              selectedCommands.length > 0 ||
              replyQuotes.length > 0 ? (
                <div
                  className="pd-composer-selection-chips -mt-0.5 mb-1.5 flex min-h-[26px] flex-wrap items-center gap-1.5 px-1"
                  aria-label={
                    t("input.selectedFilesAndSkills", {
                      defaultValue: "Selected files, skills, and commands",
                    }) as string
                  }
                >
                  {replyQuotes.length > 0 ? (
                    <ReplyQuoteChip
                      quotes={replyQuotes}
                      onRemove={onRemoveDocumentReference}
                      onRemoveAll={() => {
                        replyQuotes.forEach((quote) => onRemoveDocumentReference(quote.id));
                      }}
                    />
                  ) : null}
                  {selectedFileMentions.map((mention) => (
                    <span
                      key={mention.id || mention.path}
                      className="pd-composer-selection-chip group/chip inline-flex min-h-7 max-w-full items-center gap-0 rounded-lg border border-[var(--pd-border,#d7d2fb)] bg-[var(--pd-accent-soft,#f0edff)] px-2.5 text-[12px] font-[650] leading-none text-[var(--pd-accent-strong,#544dbd)] transition-colors duration-[120ms] hover:border-[var(--pd-border,#bdb5f2)] hover:bg-[var(--pd-accent-hover,#e9e5ff)] hover:text-[var(--pd-accent-strong,#433ba8)] dark:border-[var(--pd-accent-border,#5b21b6)] dark:bg-[var(--pd-accent-soft,#2e1065)] dark:text-[var(--pd-accent-strong,#ddd6fe)]"
                    >
                      <span className="min-w-0 truncate">{mention.name}</span>
                      <button
                        type="button"
                        className="pointer-events-none ml-0 grid h-[18px] w-0 flex-[0_0_0] place-items-center overflow-hidden border-0 bg-transparent p-0 text-[18px] font-normal leading-none text-current opacity-0 outline-none transition-[width,flex-basis,margin-left,opacity] duration-[140ms] group-focus-within/chip:pointer-events-auto group-focus-within/chip:ml-1 group-focus-within/chip:w-[18px] group-focus-within/chip:flex-[0_0_18px] group-focus-within/chip:opacity-100 group-hover/chip:pointer-events-auto group-hover/chip:ml-1 group-hover/chip:w-[18px] group-hover/chip:flex-[0_0_18px] group-hover/chip:opacity-100"
                        aria-label={
                          t("input.removeSelectedFile", {
                            name: mention.name,
                            defaultValue: `Remove ${mention.name}`,
                          }) as string
                        }
                        title={
                          t("input.remove", { defaultValue: "Remove" }) as string
                        }
                        onClick={() => onRemoveFileMention(mention.path)}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  {selectedSkills.map((skill) => (
                    <span
                      key={`${skill.slug}-${skill.command || ""}`}
                      className="pd-composer-selection-chip group/chip inline-flex min-h-7 max-w-full items-center gap-0 rounded-lg border border-[var(--pd-border,#d7d2fb)] bg-[var(--pd-accent-soft,#f0edff)] px-2.5 text-[12px] font-[650] leading-none text-[var(--pd-accent-strong,#544dbd)] transition-colors duration-[120ms] hover:border-[var(--pd-border,#bdb5f2)] hover:bg-[var(--pd-accent-hover,#e9e5ff)] hover:text-[var(--pd-accent-strong,#433ba8)] dark:border-[var(--pd-accent-border,#5b21b6)] dark:bg-[var(--pd-accent-soft,#2e1065)] dark:text-[var(--pd-accent-strong,#ddd6fe)]"
                    >
                      <span className="min-w-0 truncate">
                        {skill.name || skill.slug}
                      </span>
                      <button
                        type="button"
                        className="pointer-events-none ml-0 grid h-[18px] w-0 flex-[0_0_0] place-items-center overflow-hidden border-0 bg-transparent p-0 text-[18px] font-normal leading-none text-current opacity-0 outline-none transition-[width,flex-basis,margin-left,opacity] duration-[140ms] group-focus-within/chip:pointer-events-auto group-focus-within/chip:ml-1 group-focus-within/chip:w-[18px] group-focus-within/chip:flex-[0_0_18px] group-focus-within/chip:opacity-100 group-hover/chip:pointer-events-auto group-hover/chip:ml-1 group-hover/chip:w-[18px] group-hover/chip:flex-[0_0_18px] group-hover/chip:opacity-100"
                        aria-label={
                          t("input.removeSelectedSkill", {
                            name: skill.name || skill.slug,
                            defaultValue: `Remove ${skill.name || skill.slug}`,
                          }) as string
                        }
                        title={
                          t("input.remove", { defaultValue: "Remove" }) as string
                        }
                        onClick={() => onRemoveSkill(skill.slug, skill.command)}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  {selectedCommands.map((command) => (
                    <span
                      key={command.name}
                      className="pd-composer-selection-chip group/chip inline-flex min-h-7 max-w-full items-center gap-0 rounded-lg border border-[var(--pd-border,#d7d2fb)] bg-[var(--pd-accent-soft,#f0edff)] px-2.5 text-[12px] font-[650] leading-none text-[var(--pd-accent-strong,#544dbd)] transition-colors duration-[120ms] hover:border-[var(--pd-border,#bdb5f2)] hover:bg-[var(--pd-accent-hover,#e9e5ff)] hover:text-[var(--pd-accent-strong,#433ba8)] dark:border-[var(--pd-accent-border,#5b21b6)] dark:bg-[var(--pd-accent-soft,#2e1065)] dark:text-[var(--pd-accent-strong,#ddd6fe)]"
                    >
                      <span className="min-w-0 truncate">{command.name}</span>
                      <button
                        type="button"
                        className="pointer-events-none ml-0 grid h-[18px] w-0 flex-[0_0_0] place-items-center overflow-hidden border-0 bg-transparent p-0 text-[18px] font-normal leading-none text-current opacity-0 outline-none transition-[width,flex-basis,margin-left,opacity] duration-[140ms] group-focus-within/chip:pointer-events-auto group-focus-within/chip:ml-1 group-focus-within/chip:w-[18px] group-focus-within/chip:flex-[0_0_18px] group-focus-within/chip:opacity-100 group-hover/chip:pointer-events-auto group-hover/chip:ml-1 group-hover/chip:w-[18px] group-hover/chip:flex-[0_0_18px] group-hover/chip:opacity-100"
                        aria-label={
                          t("input.removeSelectedCommand", {
                            name: command.name,
                            defaultValue: `Remove ${command.name}`,
                          }) as string
                        }
                        title={
                          t("input.remove", { defaultValue: "Remove" }) as string
                        }
                        onClick={() => onRemoveCommand(command.name)}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}

              <CommandMenu
                commands={filteredCommands}
                selectedIndex={selectedCommandIndex}
                onSelect={onCommandSelect}
                onClose={onCloseCommandMenu}
                isOpen={isCommandMenuOpen}
                frequentCommands={frequentCommands}
                query={commandQuery}
                selectedCommands={selectedCommands}
                anchorRef={textareaRef}
              />

              <div className="relative">
                <div
                  ref={inputHighlightRef}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 overflow-hidden"
                >
                  <div className="block w-full whitespace-pre-wrap break-words px-2 pt-1.5 text-[14px] leading-6 text-transparent">
                    {renderInputWithMentions(input)}
                  </div>
                </div>
                <textarea
                  ref={textareaRef}
                  value={input}
                  onChange={onInputChange}
                  onClick={onTextareaClick}
                  onKeyDown={onTextareaKeyDown}
                  onPaste={onTextareaPaste}
                  onScroll={(event) =>
                    onTextareaScrollSync(event.target as HTMLTextAreaElement)
                  }
                  onFocus={() => onInputFocusChange?.(true)}
                  onBlur={() => onInputFocusChange?.(false)}
                  onInput={onTextareaInput}
                  placeholder={placeholder}
                  rows={2}
                  className="relative z-10 block max-h-[40vh] min-h-[48px] w-full resize-none bg-transparent px-2 pt-1.5 text-[14px] leading-6 text-neutral-900 placeholder-neutral-400 outline-none dark:text-neutral-100 dark:placeholder-neutral-500"
                />
              </div>

              {onAutoDriveChange ? (
                <div className="pd-composer-autodrive-row flex justify-end px-1 pb-1 pt-0.5">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={autoDrive === true}
                    onClick={() => onAutoDriveChange(!autoDrive)}
                    title={t("input.autoDrive.description", {
                      defaultValue: "每轮结束后检查是否达成最初目标，没达成就继续推进",
                    }) as string}
                    className={cn(
                      "inline-flex h-6 items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium transition-colors",
                      autoDrive
                        ? "border-[var(--pd-accent-border,#c4b5fd)] bg-[var(--pd-accent-soft,#f0edff)] text-[var(--pd-accent-strong,#544dbd)] dark:border-violet-700 dark:bg-violet-950/60 dark:text-violet-200"
                        : "border-neutral-200 bg-transparent text-neutral-500 hover:bg-neutral-100 dark:border-neutral-700 dark:text-neutral-400 dark:hover:bg-neutral-800",
                    )}
                  >
                    <span
                      className={cn(
                        "relative h-3.5 w-6 shrink-0 rounded-full transition-colors",
                        autoDrive ? "bg-[var(--pd-accent,#7c6cf0)]" : "bg-neutral-300 dark:bg-neutral-600",
                      )}
                      aria-hidden="true"
                    >
                      <span
                        className={cn(
                          "absolute top-0.5 h-2.5 w-2.5 rounded-full bg-white transition-[left]",
                          autoDrive ? "left-3" : "left-0.5",
                        )}
                      />
                    </span>
                    {t("input.autoDrive.label", { defaultValue: "自动推进" }) as string}
                  </button>
                </div>
              ) : null}

              <div className="pd-composer-control-row flex flex-wrap items-center gap-x-2 gap-y-1 px-1 pt-1">
                <div className="pd-composer-toolbar-left flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                  <div>
                    <button
                      ref={addTriggerRef}
                      type="button"
                      onClick={() => setIsAddMenuOpen((open) => !open)}
                      className={cn(
                        "grid h-8 w-8 place-items-center rounded-md border-0 bg-transparent p-0 text-[#333333] transition-colors hover:bg-neutral-100 hover:text-black dark:text-neutral-200 dark:hover:bg-neutral-800 dark:hover:text-white",
                        isAddMenuOpen &&
                          "bg-neutral-100 text-black dark:bg-neutral-800 dark:text-white",
                      )}
                      title={
                        t("input.addContext", {
                          defaultValue: "Add files or skills",
                        }) as string
                      }
                      aria-label={
                        t("input.addContext", {
                          defaultValue: "Add files or skills",
                        }) as string
                      }
                      aria-haspopup="menu"
                      aria-expanded={isAddMenuOpen}
                    >
                      <Plus className="h-4 w-4" strokeWidth={2.25} strokeLinecap="square" strokeLinejoin="miter" />
                    </button>
                    {isAddMenuOpen ? createPortal(
                      <div
                        ref={addMenu.panelRef}
                        role="menu"
                        style={addMenu.style}
                        className="shadow-black/10 flex flex-col overflow-hidden rounded-xl border border-[var(--pd-accent-border,#ddd6fe)] bg-white p-2 text-left shadow-xl dark:border-[var(--pd-accent-border,#4c1d95)] dark:bg-neutral-900"
                      >
                        <div
                          className="min-h-0 flex-1 overflow-y-auto [scrollbar-color:#cbc9d5_transparent] [scrollbar-width:thin]"
                        >
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setIsAddMenuOpen(false);
                            openImagePicker();
                          }}
                          className="grid w-full grid-cols-[minmax(90px,0.6fr)_minmax(0,1.4fr)] items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[var(--pd-ink,#343640)] transition-colors hover:bg-[var(--pd-neutral-hover,#f2f1f6)] hover:text-[var(--pd-accent-strong,#302b8f)] dark:text-neutral-200 dark:hover:bg-[var(--pd-accent-hover,#2e1065)] dark:hover:text-[var(--pd-accent-strong,#ddd6fe)]"
                        >
                          <span className="truncate text-[13px] font-medium text-inherit">
                            {t("input.files", { defaultValue: "Files" })}
                          </span>
                          <span className="truncate text-[11px] text-[var(--pd-muted,#687080)] dark:text-[var(--pd-muted,#b4b6c0)]">
                            {t("input.filesAndFoldersDescription", {
                              defaultValue: "Add local content as task context",
                            })}
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setIsAddMenuOpen(false);
                            directoryInputRef.current?.click();
                          }}
                          className="grid w-full grid-cols-[minmax(90px,0.6fr)_minmax(0,1.4fr)] items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[var(--pd-ink,#343640)] transition-colors hover:bg-[var(--pd-neutral-hover,#f2f1f6)] hover:text-[var(--pd-accent-strong,#302b8f)] dark:text-neutral-200 dark:hover:bg-[var(--pd-accent-hover,#2e1065)] dark:hover:text-[var(--pd-accent-strong,#ddd6fe)]"
                        >
                          <span className="truncate text-[13px] font-medium text-inherit">
                            {t("input.folders", { defaultValue: "Folders" })}
                          </span>
                          <span className="truncate text-[11px] text-[var(--pd-muted,#687080)] dark:text-[var(--pd-muted,#b4b6c0)]">
                            {t("input.foldersDescription", {
                              defaultValue: "Keep folder structure and upload all content",
                            })}
                          </span>
                        </button>
                        {COMPOSER_RUN_MODE_OPTIONS.map((option) => {
                          const Icon = option.Icon;
                          const isSelected = runMode === option.mode;
                          const label = t(option.labelKey, {
                            defaultValue: option.defaultLabel,
                          }) as string;
                          const description = t(option.descriptionKey, {
                            defaultValue: option.defaultDescription,
                          }) as string;
                          return (
                            <button
                              key={option.mode}
                              type="button"
                              role="menuitemradio"
                              aria-checked={isSelected}
                              onClick={() => {
                                onRunModeChange(option.mode);
                                setIsAddMenuOpen(false);
                              }}
                              className={cn(
                                "grid w-full grid-cols-[minmax(90px,0.6fr)_minmax(0,1.4fr)] items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[var(--pd-ink,#343640)] transition-colors hover:bg-[var(--pd-neutral-hover,#f2f1f6)] hover:text-[var(--pd-accent-strong,#302b8f)] dark:text-neutral-200 dark:hover:bg-[var(--pd-accent-hover,#2e1065)] dark:hover:text-[var(--pd-accent-strong,#ddd6fe)]",
                                isSelected
                                  ? "bg-[var(--pd-accent-selected,#eeecff)] text-[var(--pd-accent-strong,#393393)] hover:bg-[var(--pd-accent-selected,#eeecff)] dark:bg-[var(--pd-accent-selected,#2e1065)] dark:text-[var(--pd-accent-strong,#ddd6fe)] dark:hover:bg-[var(--pd-accent-hover,#2e1065)]"
                                  : "",
                              )}
                            >
                              <span className="flex min-w-0 items-center gap-2 text-[13px] font-medium text-inherit">
                                <Icon
                                  className="h-4 w-4 shrink-0 text-current"
                                  strokeWidth={1.8}
                                />
                                <span className="truncate">{label}</span>
                              </span>
                              <span className="truncate text-[11px] text-[var(--pd-muted,#687080)] dark:text-[var(--pd-muted,#b4b6c0)]">
                                {description}
                              </span>
                            </button>
                          );
                        })}
                        <div className="mt-1 px-2 py-1 text-[11px] font-medium text-[var(--pd-muted,#687080)]">
                          {t("input.skills", { defaultValue: "Skills" })}
                        </div>
                        <div className="grid gap-0.5">
                          {isSkillsLoading ? (
                            <div className="flex items-center justify-center py-5 text-[var(--pd-muted,#687080)]">
                              <Loader2 className="h-4 w-4 animate-spin" />
                            </div>
                          ) : skills.length > 0 ? (
                            skills.map((skill) => {
                              const isSelected = selectedSkillKeys.has(
                                `${skill.slug}\u0000${skill.command || ""}`,
                              );
                              return (
                                <button
                                  key={`${skill.slug}-${skill.command || ""}`}
                                  type="button"
                                  role="menuitemcheckbox"
                                  aria-checked={isSelected}
                                  onClick={() => {
                                    onSelectSkill(skill);
                                    setIsAddMenuOpen(false);
                                  }}
                                  className={cn(
                                    "grid w-full grid-cols-[minmax(90px,0.6fr)_minmax(0,1.4fr)] gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--pd-ink,#343640)] transition-colors hover:bg-[var(--pd-neutral-hover,#f2f1f6)] hover:text-[var(--pd-accent-strong,#302b8f)] dark:text-neutral-200 dark:hover:bg-[var(--pd-accent-hover,#2e1065)] dark:hover:text-[var(--pd-accent-strong,#ddd6fe)]",
                                    isSelected
                                      ? "bg-[var(--pd-accent-selected,#eeecff)] text-[var(--pd-accent-strong,#393393)] hover:bg-[var(--pd-accent-selected,#eeecff)] dark:bg-[var(--pd-accent-selected,#2e1065)] dark:text-[var(--pd-accent-strong,#ddd6fe)] dark:hover:bg-[var(--pd-accent-hover,#2e1065)]"
                                      : "",
                                  )}
                                >
                                  <span className="truncate font-medium text-inherit">
                                    {renderMatchHighlights(
                                      skill.name || skill.slug,
                                      skillQuery,
                                    )}
                                  </span>
                                  <span className="truncate text-[var(--pd-muted,#687080)]">
                                    {renderMatchHighlights(
                                      skill.description || "",
                                      skillQuery,
                                    )}
                                  </span>
                                </button>
                              );
                            })
                          ) : (
                            <div className="px-3 py-4 text-center text-[12px] text-[var(--pd-muted,#687080)]">
                              {t("input.noSkills", {
                                defaultValue: "No skills available",
                              })}
                            </div>
                          )}
                        </div>
                        </div>
                        <div className="relative mt-1 shrink-0">
                          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--pd-muted,#687080)]" />
                          <input
                            type="search"
                            value={skillQuery}
                            onChange={(event) =>
                              setSkillQuery(event.target.value)
                            }
                            placeholder={
                              t("input.searchSkills", {
                                defaultValue: "Search skills",
                              }) as string
                            }
                            className="h-8 w-full rounded-lg border border-neutral-200 bg-[#f8f7fa] pl-8 pr-2 text-[12px] outline-none focus:border-[var(--pd-accent-border,#c4b5fd)] dark:border-neutral-700 dark:bg-neutral-800 dark:focus:border-[var(--pd-focus,#6d28d9)]"
                          />
                        </div>
                      </div>, document.body
                    ) : null}
                  </div>
                  <div className="relative">
                    <button
                      ref={permissionTriggerRef}
                      type="button"
                      disabled={permissionSelectorDisabled}
                      onClick={() => {
                        if (permissionSelectorDisabled) return;
                        setIsPermissionMenuOpen((open) => !open);
                      }}
                      className={cn(
                        "pd-composer-permission-button pd-composer-icon-button inline-flex h-8 min-w-28 max-w-[132px] items-center justify-center gap-1.5 rounded-md border px-2 text-[12px] font-medium transition-colors sm:max-w-[190px]",
                        permissionSelectorDisabled
                          ? "cursor-not-allowed border-transparent text-[var(--pd-muted,#687080)] opacity-45 dark:text-[var(--pd-muted,#b4b6c0)]"
                          : permissionMode === "bypassPermissions"
                            ? "pd-composer-permission-bypass border-transparent bg-transparent text-[var(--pd-warning-ink)] hover:bg-neutral-100 dark:hover:bg-neutral-800"
                            : "border-transparent bg-transparent text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800",
                      )}
                      title={selectedPermissionLabel}
                      aria-label={selectedPermissionLabel}
                      aria-haspopup="menu"
                      aria-expanded={
                        permissionSelectorDisabled
                          ? false
                          : isPermissionMenuOpen
                      }
                    >
                      <SelectedPermissionIcon
                        className="block h-3 w-3 shrink-0"
                        strokeWidth={1.8}
                      />
                      <span className="pd-composer-permission-label truncate">
                        {selectedPermissionLabel}
                      </span>
                      <ChevronDown
                        className={cn(
                          "pd-composer-control-chevron h-3.5 w-3.5 shrink-0 transition-transform",
                          isPermissionMenuOpen && "rotate-180",
                        )}
                        strokeWidth={2}
                      />
                    </button>
                    {isPermissionMenuOpen ? createPortal(
                      <div ref={permissionMenu.panelRef} style={permissionMenu.style}
                        role="menu"
                        className="shadow-black/10 overflow-y-auto overscroll-contain rounded-[10px] border border-[var(--pd-accent-border,#ddd6fe)] bg-[rgba(255,255,255,.995)] p-[5px] text-left font-sans tracking-normal shadow-xl [font-synthesis:none] dark:border-[var(--pd-accent-border,#4c1d95)] dark:bg-neutral-900"
                      >
                        {PERMISSION_MODE_OPTIONS.map((option) => {
                          const Icon = option.Icon;
                          const isSelected = permissionMode === option.mode;
                          const label = t(option.labelKey, {
                            defaultValue: option.defaultLabel,
                          }) as string;
                          const description = t(option.descriptionKey, {
                            defaultValue: option.defaultDescription,
                          }) as string;

                          return (
                            <button
                              key={option.mode}
                              type="button"
                              role="menuitemradio"
                              aria-checked={isSelected}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => {
                                onPermissionModeChange(option.mode);
                                setIsPermissionMenuOpen(false);
                              }}
                              className={cn(
                                "relative grid min-h-10 w-full grid-cols-[18px_minmax(0,1fr)_14px] items-center gap-[5px] rounded-[7px] border-0 bg-transparent px-2 py-1 text-left text-[var(--pd-ink,#343640)] transition-colors hover:bg-[var(--pd-accent-hover,#f7f6ff)] dark:text-neutral-200 dark:hover:bg-[var(--pd-accent-hover,#2e1065)]",
                                isSelected
                                    ? "bg-[var(--pd-accent-selected,#eeecff)] text-[var(--pd-accent-strong,#393393)] hover:bg-[var(--pd-accent-selected,#eeecff)] dark:bg-[var(--pd-accent-selected,#2e1065)] dark:text-[var(--pd-accent-strong,#ddd6fe)] dark:hover:bg-[var(--pd-accent-hover,#2e1065)]"
                                    : "",
                              )}
                            >
                              <Icon
                                className="h-3 w-3 shrink-0 text-current"
                                strokeWidth={1.8}
                              />
                              <span className="min-w-0">
                                <span className="block truncate text-[12px] font-semibold text-inherit">
                                  {label}
                                </span>
                                <span className={cn("mt-0.5 block text-[11px] leading-4", isSelected ? "text-inherit" : "text-[var(--pd-muted,#687080)]")}>
                                  {description}
                                </span>
                              </span>
                              {isSelected ? (
                                <Check
                                  className="h-3 w-3 shrink-0 text-current"
                                  strokeWidth={2}
                                />
                              ) : null}
                            </button>
                          );
                        })}
                      </div>, document.body
                    ) : null}
                  </div>
                  {COMPOSER_RUN_MODE_OPTIONS.filter(
                    (option) => option.mode === runMode,
                  ).map((option) => {
                    const Icon = option.Icon;
                    const label = t(option.labelKey, {
                      defaultValue: option.defaultLabel,
                    }) as string;
                    return (
                      <span
                        key={option.mode}
                        className="pd-composer-selection-chip group/chip inline-flex min-h-7 max-w-full items-center gap-1 rounded-lg border border-[var(--pd-border,#d7d2fb)] bg-[var(--pd-accent-soft,#f0edff)] px-2.5 text-[12px] font-[650] leading-none text-[var(--pd-accent-strong,#544dbd)] transition-colors duration-[120ms] hover:border-[var(--pd-border,#bdb5f2)] hover:bg-[var(--pd-accent-hover,#e9e5ff)] hover:text-[var(--pd-accent-strong,#433ba8)] dark:border-[var(--pd-accent-border,#5b21b6)] dark:bg-[var(--pd-accent-soft,#2e1065)] dark:text-[var(--pd-accent-strong,#ddd6fe)]"
                      >
                        <Icon
                          className="h-3.5 w-3.5 shrink-0"
                          strokeWidth={1.8}
                        />
                        <span className="pd-composer-run-mode-label min-w-0 truncate">{label}</span>
                        <button
                          type="button"
                          className="pointer-events-none ml-0 grid h-[18px] w-0 flex-[0_0_0] place-items-center overflow-hidden border-0 bg-transparent p-0 text-[18px] font-normal leading-none text-current opacity-0 outline-none transition-[width,flex-basis,margin-left,opacity] duration-[140ms] group-focus-within/chip:pointer-events-auto group-focus-within/chip:ml-1 group-focus-within/chip:w-[18px] group-focus-within/chip:flex-[0_0_18px] group-focus-within/chip:opacity-100 group-hover/chip:pointer-events-auto group-hover/chip:ml-1 group-hover/chip:w-[18px] group-hover/chip:flex-[0_0_18px] group-hover/chip:opacity-100"
                          aria-label={
                            t("input.removeSelectedRunMode", {
                              name: label,
                              defaultValue: `Remove ${label}`,
                            }) as string
                          }
                          title={
                            t("input.remove", {
                              defaultValue: "Remove",
                            }) as string
                          }
                          onClick={() => onRunModeChange("agent")}
                        >
                          ×
                        </button>
                      </span>
                    );
                  })}
                </div>

                <div
                  className={cn(
                    "pd-composer-toolbar-right ml-auto flex shrink-0 items-center gap-3",
                    compact && "relative",
                  )}
                >
                {agents.length > 0 ? (
                  <div className="pd-composer-agent-control min-w-0">
                    <button
                      type="button"
                      ref={agentTriggerRef}
                      onClick={() => setIsAgentMenuOpen((open) => !open)}
                      className={cn(
                        "pd-composer-icon-button pd-composer-select-trigger inline-flex h-8 max-w-[220px] items-center justify-center gap-1.5 rounded-lg border border-transparent px-2 text-[13px] font-medium text-neutral-700 transition-colors hover:border-[var(--pd-border,#ddd9f2)] hover:bg-[var(--pd-accent-hover,#f7f6ff)] hover:text-[var(--pd-accent-strong,#4440a8)] dark:text-neutral-200 dark:hover:border-[var(--pd-accent-border,#5b21b6)] dark:hover:bg-[var(--pd-accent-hover,#2e1065)] dark:hover:text-[var(--pd-accent-strong,#ddd6fe)]",
                        isAgentMenuOpen &&
                          "border-[var(--pd-border,#ddd9f2)] bg-[var(--pd-accent-soft,#f7f6ff)] text-[var(--pd-accent-strong,#4440a8)] dark:border-violet-800 dark:bg-violet-950/40 dark:text-violet-200",
                      )}
                      title={`${t("input.agents.select", { defaultValue: "Select agent" }) as string} · ${selectedAgentLabel}`}
                      aria-label={`${t("input.agents.select", { defaultValue: "Select agent" }) as string}: ${selectedAgentLabel}`}
                      aria-haspopup="menu"
                      aria-expanded={isAgentMenuOpen}
                    >
                      <Bot className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
                      <span className="min-w-0 truncate">{selectedAgentLabel}</span>
                      <ChevronDown
                        className={cn(
                          "pd-composer-control-chevron h-3.5 w-3.5 shrink-0 transition-transform",
                          isAgentMenuOpen && "rotate-180",
                        )}
                        strokeWidth={2}
                      />
                    </button>
                    {isAgentMenuOpen ? createPortal(
                      <div
                        ref={agentMenu.panelRef}
                        role="menu"
                        aria-label={
                          t("input.agents.select", {
                            defaultValue: "Select agent",
                          }) as string
                        }
                        style={agentMenu.style}
                        className="pd-composer-agent-menu z-50 flex flex-col overflow-hidden rounded-xl border border-[var(--pd-accent-border,#ddd6fe)] bg-white p-1.5 text-left shadow-xl shadow-[var(--pd-accent,#2e1065)]/10 dark:border-violet-900/70 dark:bg-neutral-900"
                      >
                        <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-color:#cbc9d5_transparent] [scrollbar-width:thin]">
                          {agentMenuItems.map((item) => {
                            const isSelected = item.id === selectedAgentId;
                            return (
                              <button
                                key={item.id ?? "default"}
                                type="button"
                                role="menuitemradio"
                                aria-checked={isSelected}
                                onClick={() => {
                                  onAgentSelectionChange?.(item.id);
                                  setIsAgentMenuOpen(false);
                                }}
                                className={cn(
                                  "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] transition-colors",
                                  isSelected
                                    ? "bg-[var(--pd-accent-soft,#f0edff)] font-semibold text-[var(--pd-accent-strong,#544dbd)] dark:bg-violet-950/60 dark:text-violet-200"
                                    : "text-neutral-700 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800",
                                )}
                              >
                                <Bot className="h-4 w-4 shrink-0 text-current" strokeWidth={1.8} />
                                <span className="min-w-0 truncate">{item.name}</span>
                                {item.roleLabel ? (
                                  <span className="shrink-0 truncate text-[11px] font-normal text-neutral-500 dark:text-neutral-400">
                                    {item.roleLabel}
                                  </span>
                                ) : null}
                                {item.modelLabel ? (
                                  <span
                                    className="shrink-0 truncate text-[11px] font-normal text-neutral-400 dark:text-neutral-500"
                                    title={item.modelLabel}
                                  >
                                    {item.modelLabel}
                                  </span>
                                ) : null}
                                {isSelected ? (
                                  <Check className="ml-auto h-3.5 w-3.5 shrink-0" strokeWidth={2.2} />
                                ) : null}
                              </button>
                            );
                          })}
                        </div>
                      </div>,
                      document.body,
                    ) : null}
                  </div>
                ) : null}
                {reviewRequestTarget && onRequestReview ? (
                  <button
                    type="button"
                    onClick={() => onRequestReview()}
                    disabled={isReviewPending}
                    className={cn(
                      "pd-composer-icon-button pd-composer-review-button inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-transparent text-neutral-500 transition-colors hover:border-[var(--pd-border,#ddd9f2)] hover:bg-[var(--pd-accent-soft,#f7f6ff)] hover:text-[var(--pd-accent-strong,#4440a8)] disabled:cursor-not-allowed disabled:opacity-50 dark:text-neutral-400 dark:hover:border-violet-800 dark:hover:bg-violet-950/40 dark:hover:text-violet-200",
                    )}
                    title={t("input.agents.review.request", {
                      defaultValue: "Ask {{name}} to review",
                      name: reviewRequestTarget.reviewerName,
                    }) as string}
                    aria-label={t("input.agents.review.request", {
                      defaultValue: "Ask {{name}} to review",
                      name: reviewRequestTarget.reviewerName,
                    }) as string}
                  >
                    {isReviewPending ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" strokeWidth={1.8} />
                    ) : (
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
                    )}
                  </button>
                ) : null}
                <div className="pd-composer-model-control min-w-0">
                    <button
                      type="button"
                      disabled={!isModelCatalogLoading && modelCatalog.length === 0 && !modelCatalogError}
                      ref={modelMenu.triggerRef}
                      onClick={() => { setIsModelMenuOpen((open) => !open); setAdvancedModelId(null); }}
                      className={cn(
                        "disabled:cursor-not-allowed disabled:opacity-40",
                        "pd-composer-icon-button inline-flex h-8 max-w-[220px] items-center justify-center gap-1.5 rounded-lg border border-transparent px-2 text-[13px] font-medium text-neutral-700 transition-colors hover:border-[var(--pd-border,#ddd9f2)] hover:bg-[var(--pd-accent-hover,#f7f6ff)] hover:text-[var(--pd-accent-strong,#4440a8)] dark:text-neutral-200 dark:hover:border-[var(--pd-accent-border,#5b21b6)] dark:hover:bg-[var(--pd-accent-hover,#2e1065)] dark:hover:text-[var(--pd-accent-strong,#ddd6fe)]",
                        isModelMenuOpen &&
                          "border-[var(--pd-border,#ddd9f2)] bg-[var(--pd-accent-soft,#f7f6ff)] text-[var(--pd-accent-strong,#4440a8)] dark:border-[var(--pd-accent-border,#5b21b6)] dark:bg-[var(--pd-accent-soft,#2e1065)] dark:text-[var(--pd-accent-strong,#ddd6fe)]",
                      )}
                      title={
                        modelScope.scope === "agent"
                          ? (t("input.models.agentScope", {
                              defaultValue: "Choose a model for {{name}}",
                              name: modelScope.agentName ?? "",
                            }) as string)
                          : (t("input.models.change", {
                              defaultValue: "Select model",
                            }) as string)
                      }
                      aria-haspopup="dialog"
                      aria-expanded={isModelMenuOpen}
                    >
                      <Sparkles className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
                      <span className="min-w-0 truncate">{selectedModelLabel}</span>
                      {modelScope.scope === "agent" ? (
                        <span
                          className="pd-composer-model-scope shrink-0 rounded px-1 text-[10px] font-normal text-neutral-400 dark:text-neutral-500"
                          title={
                            t("input.models.agentScopeBadge", {
                              defaultValue: "Model scope: {{name}}",
                              name: modelScope.agentName ?? "",
                            }) as string
                          }
                        >
                          {modelScopeLabel}
                        </span>
                      ) : null}
                      {selectedReasoningLabel && (
                        <span className="pd-composer-thinking-label shrink-0 font-normal text-[var(--pd-muted,#687080)] dark:text-[var(--pd-muted,#b4b6c0)]">
                          {selectedReasoningLabel}
                        </span>
                      )}
                      <ChevronDown
                        className={cn(
                          "pd-composer-control-chevron h-3.5 w-3.5 shrink-0 transition-transform",
                          isModelMenuOpen && "rotate-180",
                        )}
                        strokeWidth={2}
                      />
                    </button>
                    {modelMenuVisible ? createPortal(
                      <div
                        role="dialog"
                        data-dialog-surface
                        aria-label={
                          t("input.models.change", {
                            defaultValue: "Select model",
                          }) as string
                        }
                        ref={modelMenu.menuRef}
                        style={modelMenu.menuStyle}
                        className="pd-composer-model-menu shadow-black/10 z-50 flex flex-col rounded-xl border border-[var(--pd-accent-border,#ddd6fe)] bg-white text-left shadow-xl dark:border-[var(--pd-accent-border,#4c1d95)] dark:bg-neutral-900"
                      >
                        <div className={cn("min-h-0 min-w-0 flex-col p-2", modelMenu.inline && advancedModel ? "hidden" : "flex")}>
                          <div className="relative mb-1.5 shrink-0">
                            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--pd-muted,#687080)]" />
                            <input
                              type="search"
                              value={modelQuery}
                              onChange={(event) =>
                                setModelQuery(event.target.value)
                              }
                              placeholder={
                                t("input.models.search", {
                                  defaultValue: "Search models",
                                }) as string
                              }
                              className="h-8 w-full rounded-lg border border-neutral-200 bg-neutral-50 pl-8 pr-2 text-[12px] outline-none focus:border-[var(--pd-accent-border,#c4b5fd)] focus:bg-white dark:border-neutral-700 dark:bg-neutral-800 dark:focus:border-[var(--pd-focus,#6d28d9)]"
                              autoFocus
                            />
                          </div>
                          {modelScope.scope === "agent" ? (
                            <div
                              className="mb-1.5 flex shrink-0 items-center justify-between gap-2 rounded-lg bg-[var(--pd-accent-soft,#f7f6ff)] px-2 py-1.5 text-[11px] text-[var(--pd-accent-strong,#4440a8)] dark:bg-violet-950/40 dark:text-violet-200"
                              data-model-scope="agent"
                            >
                              <span className="min-w-0 truncate">
                                {t("input.models.agentScope", {
                                  defaultValue: "Choose a model for {{name}}",
                                  name: modelScope.agentName ?? "",
                                })}
                              </span>
                              <button
                                type="button"
                                className="shrink-0 rounded px-1 font-medium hover:underline"
                                onClick={() => {
                                  if (!modelScope.agentId) return;
                                  onAgentModelChange?.(modelScope.agentId, null);
                                  setIsModelMenuOpen(false);
                                  setAdvancedModelId(null);
                                }}
                              >
                                {t("input.models.followSession", {
                                  defaultValue: "Follow session",
                                })}
                              </button>
                            </div>
                          ) : null}
                          <div data-model-list className="max-h-64 min-h-0 overflow-y-auto [scrollbar-color:#c1c1c1_transparent] [scrollbar-width:thin] [&::-webkit-scrollbar-button]:h-0 [&::-webkit-scrollbar-button]:w-0 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[#c1c1c1] [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar]:w-1.5">
                            {modelCatalogError ? (
                              <div className="px-3 py-3 text-[12px] text-red-500" role="alert">{modelCatalogError}</div>
                            ) : null}
                            {isModelCatalogLoading ? (
                              <div className="flex justify-center py-8 text-[var(--pd-muted,#687080)]">
                                <Loader2 className="h-4 w-4 animate-spin" />
                              </div>
                            ) : filteredModels.length === 0 ? (
                              <div className="px-3 py-6 text-center text-[12px] text-[var(--pd-muted,#687080)]">
                                {t("input.models.empty", {
                                  defaultValue: "No matching models",
                                })}
                              </div>
                            ) : (
                              visibleModelGroups.map(({ provider, models }) => (
                                <div
                                  key={provider === null ? "auto" : `provider:${provider}`}
                                  role="group"
                                  aria-label={provider ?? (t("input.models.auto", { defaultValue: "Auto" }) as string)}
                                  className={cn(
                                    "mb-1 last:mb-0",
                                    provider === null && visibleModelGroups.length > 1 &&
                                      "border-b border-neutral-200 pb-2 dark:border-neutral-700",
                                  )}
                                >
                                  {provider !== null ? (
                                    <div className="sticky top-0 z-10 truncate bg-white px-[9px] pb-1 pt-2 text-[10px] font-medium text-[var(--pd-muted,#687080)] dark:bg-neutral-900 dark:text-[var(--pd-muted,#b4b6c0)]" title={provider}>
                                      {provider}
                                    </div>
                                  ) : null}
                                  {models.map((item) => {
                                    const isAuto = item.id === "router/auto";
                                    const isAgentScope = modelScope.scope === "agent";
                                    /**
                                     * 成员作用域里高亮的是「该成员自己的模型」，不是会话模型——
                                     * 否则看上去就像所有成员共用一个模型。
                                     */
                                    const isSelected = isAgentScope
                                      ? Boolean(
                                          modelScope.model &&
                                            modelScope.model.provider === item.provider &&
                                            modelScope.model.model === item.model,
                                        )
                                      : (item.id === selectedModelId ||
                                          (isExecutorModel(item) && modelSelection?.mode === "model" && modelSelection.provider === item.provider && executorBaseModel(modelSelection.model) === item.model));
                                    /**
                                     * 成员的专属模型只存 provider/model，没有 reasoning/speed，
                                     * 所以成员作用域里不展开「高级设置」，避免改了却没生效。
                                     */
                                    const isExecutor = isExecutorModel(item);
                                    const hasAdvanced = (!isAgentScope && Boolean(
                                      item.capabilities.reasoning ||
                                      item.capabilities.speed,
                                    )) || (!isAgentScope && isExecutor);
                                    return (
                                      <div
                                        key={item.id}
                                        className={cn(
                                          "group flex items-center rounded-lg text-[var(--pd-ink,#343640)] transition-colors hover:bg-[var(--pd-accent-hover,#f7f6ff)] hover:text-[var(--pd-accent-strong,#373390)] dark:text-neutral-200 dark:hover:bg-[var(--pd-accent-hover,#2e1065)] dark:hover:text-[var(--pd-accent-strong,#ddd6fe)]",
                                          isSelected
                                            ? "bg-[var(--pd-accent-selected,#eeecff)] font-[650] text-[var(--pd-accent-strong,#393393)] hover:bg-[var(--pd-accent-selected,#eeecff)] dark:bg-[var(--pd-accent-selected,#2e1065)] dark:text-[var(--pd-accent-strong,#ddd6fe)] dark:hover:bg-[var(--pd-accent-hover,#2e1065)]"
                                            : "",
                                          !item.available &&
                                            !isAuto &&
                                            "opacity-45",
                                        )}
                                      >
                                        <button
                                          type="button"
                                          disabled={!item.available}
                                          onClick={() => {
                                            if (isAgentScope) {
                                              // 成员作用域：改的是这个成员自己的模型，不动会话默认模型。
                                              if (!modelScope.agentId) return;
                                              const agentModel = toAgentModel(item);
                                              if (!agentModel) return;
                                              onAgentModelChange?.(
                                                modelScope.agentId,
                                                agentModel,
                                              );
                                            } else {
                                              if (isExecutor) {
                                                // 选中执行器并展开二级菜单，供用户选择底层模型。
                                                const alreadyThisExecutor = modelSelection?.mode === "model"
                                                  && modelSelection.provider === "local-executor"
                                                  && executorBaseModel(modelSelection.model) === item.model;
                                                if (!alreadyThisExecutor) {
                                                  onModelSelectionChange(
                                                    buildExplicitSelection(
                                                      item,
                                                      preserveParamsForModel(item, modelSelection),
                                                    ),
                                                  );
                                                }
                                                setAdvancedModelId((current) => current === item.id ? null : item.id);
                                                return;
                                              }
                                              onModelSelectionChange(
                                                isAuto
                                                  ? { mode: "auto" }
                                                  : buildExplicitSelection(
                                                      item,
                                                      preserveParamsForModel(
                                                        item,
                                                        modelSelection,
                                                      ),
                                                    ),
                                              );
                                            }
                                            setIsModelMenuOpen(false);
                                            setAdvancedModelId(null);
                                          }}
                                          className="flex h-[27px] min-w-0 flex-1 items-center truncate border-0 bg-transparent pl-[9px] pr-0 text-left text-[12px] text-inherit"
                                          title={`${item.displayName} · ${item.provider}`}
                                        >
                                          {item.displayName}
                                        </button>
                                        {hasAdvanced ? (
                                          <button
                                            type="button"
                                            onMouseDown={(event) =>
                                              event.preventDefault()
                                            }
                                            onClick={() =>
                                              setAdvancedModelId((current) =>
                                                current === item.id
                                                  ? null
                                                  : item.id,
                                              )
                                            }
                                            className={cn(
                                              "mr-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--pd-muted,#687080)] transition hover:bg-[var(--pd-accent-hover,#ede9fe)] hover:text-[var(--pd-accent-strong,#6d28d9)] dark:hover:bg-[var(--pd-accent-hover,#2e1065)] dark:hover:text-[var(--pd-accent-strong,#ddd6fe)]",
                                              advancedModelId === item.id &&
                                                "bg-[var(--pd-accent-soft,#ede9fe)] text-[var(--pd-accent-strong,#6d28d9)] dark:bg-[var(--pd-accent-soft,#2e1065)] dark:text-[var(--pd-accent-strong,#ddd6fe)]",
                                            )}
                                            title={
                                              t("input.models.advanced", {
                                                defaultValue: "Advanced settings",
                                              }) as string
                                            }
                                            aria-expanded={
                                              advancedModelId === item.id
                                            }
                                          >
                                            <ChevronRight
                                              className="h-3.5 w-3.5"
                                              strokeWidth={2}
                                            />
                                          </button>
                                        ) : null}
                                      </div>
                                    );
                                  })}
                                </div>
                              ))
                            )}
                          </div>
                        </div>
                        {advancedModel ? (
                          <aside
                            aria-label={
                              t("input.models.advanced", {
                                defaultValue: "Model advanced settings",
                              }) as string
                            }
                            onMouseDown={(event) => {
                              if (
                                (event.target as HTMLElement | null)?.closest(
                                  "input",
                                )
                              ) {
                                return;
                              }
                              event.preventDefault();
                            }}
                            ref={modelMenu.advancedRef}
                            style={modelMenu.advancedStyle}
                            data-side={modelMenu.side}
                            className={cn(
                              "min-h-0 overflow-y-auto overscroll-contain rounded-[10px] bg-white p-[9px] text-[var(--pd-muted,#505260)] dark:bg-neutral-900 dark:text-neutral-300",
                              !modelMenu.inline && "border border-[var(--pd-accent-border,#c4b5fd)] shadow-xl shadow-black/10 dark:border-[var(--pd-accent-border,#5b21b6)]",
                            )}
                          >
                            {modelMenu.inline && <button type="button" className="mb-2 flex w-full items-center gap-1 rounded-md px-1 py-1.5 text-left text-xs hover:bg-[var(--pd-accent-hover,#f5f3ff)] dark:hover:bg-[var(--pd-accent-hover,#2e1065)]"
                              onClick={() => setAdvancedModelId(null)}>
                              <ChevronLeft className="h-3.5 w-3.5" />{t("input.models.backToModels")}
                            </button>}
                            {isExecutorModel(advancedModel) ? (
                              <div>
                                <h2 className="mb-1 text-[12px] font-bold text-[var(--pd-ink,#454650)] dark:text-neutral-100">
                                  {advancedModel.model === "workbuddy" ? "WorkBuddy 模型" : advancedModel.model === "doubao" ? "豆包模型" : "OpenCode 模型"}
                                </h2>
                                <p className="mb-2 text-[11px] leading-relaxed text-[var(--pd-muted,#687080)] dark:text-neutral-400">
                                  选择该执行器本次使用的模型。
                                </p>
                                {(EXECUTOR_UNDERLYING_MODELS[advancedModel.model] || []).map((opt) => {
                                  const current = modelSelection?.mode === "model" && modelSelection.provider === "local-executor"
                                    ? modelSelection.model
                                    : "";
                                  const currentBase = executorBaseModel(current);
                                  const currentUnderlying = executorUnderlyingModel(current);
                                  const selected = currentBase === advancedModel.model && currentUnderlying === opt.id;
                                  return (
                                    <button
                                      key={opt.id || "__default__"}
                                      type="button"
                                      aria-pressed={selected}
                                      className={cn(
                                        "mb-1 flex w-full items-center justify-between rounded-md px-[7px] py-1.5 text-left text-[11px] hover:bg-[var(--pd-accent-hover,#f5f3ff)] dark:hover:bg-[var(--pd-accent-hover,#2e1065)]",
                                        selected && "bg-[var(--pd-accent-selected,#eeecff)] font-medium text-[var(--pd-accent-strong,#393393)] dark:bg-[var(--pd-accent-selected,#2e1065)] dark:text-[var(--pd-accent-strong,#ddd6fe)]",
                                      )}
                                      onClick={() => {
                                        const nextModel = opt.id ? `${advancedModel.model}::${opt.id}` : advancedModel.model;
                                        onModelSelectionChange({ mode: "model", provider: "local-executor", model: nextModel });
                                        setIsModelMenuOpen(false);
                                        setAdvancedModelId(null);
                                      }}
                                    >
                                      <span className="min-w-0 truncate">{opt.label}</span>
                                      {selected && <Check className="ml-2 h-3 w-3 shrink-0" />}
                                    </button>
                                  );
                                })}
                              </div>
                            ) : null}
                            {advancedModel.capabilities.reasoning ? (
                              <div>
                                <h2 className="mb-1 text-[12px] font-bold text-[var(--pd-ink,#454650)] dark:text-neutral-100">
                                  {t("input.models.reasoning", {
                                    defaultValue: "Reasoning",
                                  })}
                                </h2>
                                <button type="button" aria-pressed={advancedParams.reasoning === undefined}
                                  className="mb-1 w-full rounded-md px-[7px] py-1 text-left text-[11px] hover:bg-[var(--pd-accent-hover,#f5f3ff)] dark:hover:bg-[var(--pd-accent-hover,#2e1065)]"
                                  onClick={() => selectReasoning(advancedModel)}>
                                  {t('input.models.reasoningMenuLevels.default', { defaultValue: 'Default' })}
                                  {advancedParams.reasoning === undefined && <Check className="float-right h-3 w-3" />}
                                </button>
                                <CapabilityOptionList
                                  values={capabilityValues(
                                    advancedModel.capabilities.reasoning,
                                  )}
                                  labels={reasoningMenuLabels}
                                  currentValue={advancedParams.reasoning}
                                  onSelect={(reasoning) => selectReasoning(advancedModel, reasoning)}
                                />
                              </div>
                            ) : null}
                            {advancedModel.capabilities.speed ? (
                              <div
                                className={cn(
                                  advancedModel.capabilities.reasoning
                                    ? "mt-2 border-t border-[var(--pd-border,#e7e4f1)] pt-2 dark:border-neutral-800"
                                    : "",
                                )}
                              >
                                <h2 className="mb-1 text-[12px] font-bold text-[var(--pd-ink,#454650)] dark:text-neutral-100">
                                  {t("input.models.speed", {
                                    defaultValue: "Speed",
                                  })}
                                </h2>
                                <CapabilityOptionList
                                  values={speedOptionValues(
                                    advancedModel.capabilities.speed,
                                  )}
                                  labels={speedLabels}
                                  currentValue={advancedParams.speed}
                                  onSelect={(speed) =>
                                    updateModelParams(advancedModel, { speed })
                                  }
                                />
                              </div>
                            ) : null}
                          </aside>
                        ) : null}
                      </div>, document.body
                    ) : null}
                  </div>

                  <div className="pd-composer-reasoning-control relative">
                    <button
                      ref={reasoningTriggerRef}
                      type="button"
                      disabled={!selectedModel}
                      onClick={() => setIsReasoningMenuOpen((open) => !open)}
                      className={cn(
                        "pd-composer-icon-button inline-flex h-8 min-w-[44px] items-center justify-center gap-1 rounded-lg px-1.5 text-[11px] transition",
                        "text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800",
                        !selectedModel && "cursor-not-allowed opacity-45",
                        isReasoningMenuOpen &&
                          "bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100",
                      )}
                      title={
                        selectedModel
                          ? (`${t("input.models.reasoning", { defaultValue: "Reasoning" })}: ${reasoningTriggerLabel}`)
                          : (t("input.models.reasoningNoModel", {
                              defaultValue: "Select a model to set the reasoning strength",
                            }) as string)
                      }
                      aria-label={t("input.models.reasoning", { defaultValue: "Reasoning" }) as string}
                      aria-haspopup="menu"
                      aria-expanded={isReasoningMenuOpen}
                    >
                      <Gauge className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                      <span className="pd-composer-reasoning-value truncate">
                        {reasoningTriggerLabel}
                      </span>
                    </button>
                    {isReasoningMenuOpen ? createPortal(
                      <div
                        ref={reasoningMenu.panelRef}
                        style={reasoningMenu.style}
                        role="menu"
                        aria-label={t("input.models.reasoning", { defaultValue: "Reasoning" }) as string}
                        className="overflow-y-auto overscroll-contain rounded-lg border border-[var(--pd-accent-border,#ddd6fe)] bg-white p-[5px] text-left shadow-xl shadow-[var(--pd-accent,#2e1065)]/10 dark:border-violet-900/70 dark:bg-neutral-900"
                      >
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={effectiveReasoning === undefined}
                          disabled={!selectedModel || reasoningOptionValues.length === 0}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => handleReasoningSelect(undefined)}
                          className={cn(
                            "grid h-[26px] w-full grid-cols-[1fr_14px] items-center rounded-md border border-transparent bg-transparent px-[7px] text-left text-[12px] text-[#595b67] transition-colors hover:border-[var(--pd-accent-border,#e4e0fb)] hover:bg-[var(--pd-accent-soft,#f7f6ff)] hover:text-[var(--pd-accent-strong,#4742a9)] disabled:cursor-not-allowed disabled:opacity-45 dark:text-neutral-300 dark:hover:border-violet-800 dark:hover:bg-violet-950/40 dark:hover:text-violet-200",
                            effectiveReasoning === undefined &&
                              "border-[var(--pd-accent-border,#d6d1ff)] bg-[var(--pd-accent-soft,#eeecff)] font-[650] text-[var(--pd-accent-strong,#393393)] dark:border-violet-700 dark:bg-violet-950/70 dark:text-violet-200",
                          )}
                        >
                          <span>{t("input.models.reasoningLevels.default", { defaultValue: "Default" })}</span>
                          {effectiveReasoning === undefined ? (
                            <Check className="h-[10px] w-[10px]" strokeWidth={2} />
                          ) : null}
                        </button>
                        {reasoningOptionValues.length > 0 ? (
                          <CapabilityOptionList
                            values={reasoningOptionValues}
                            labels={reasoningLabels}
                            currentValue={effectiveReasoning}
                            onSelect={(reasoning) => handleReasoningSelect(reasoning)}
                          />
                        ) : (
                          <div className="px-[7px] py-2 text-[11px] text-neutral-400 dark:text-neutral-500">
                            {t("input.models.reasoningUnsupported", {
                              defaultValue: "The selected model has no reasoning-strength setting.",
                            })}
                          </div>
                        )}
                      </div>, document.body
                    ) : null}
                  </div>

                  {primaryAction === "stop" ? (
                    <button
                      type="button"
                      onClick={onAbortSession}
                      disabled={isAbortPending || !canAbortSession}
                      className={cn(
                        "inline-flex h-8 w-8 items-center justify-center rounded-lg bg-red-500 text-white transition hover:bg-red-600",
                        isAbortPending &&
                          "cursor-wait opacity-70 hover:bg-red-500",
                      )}
                      title={
                        isAbortPending
                          ? (t("input.stopping", {
                              defaultValue: "Stopping...",
                            }) as string)
                          : (t("input.stop", {
                              defaultValue: "Stop",
                            }) as string)
                      }
                    >
                      {isAbortPending ? (
                        <Loader2
                          className="h-4 w-4 animate-spin"
                          strokeWidth={2.25}
                        />
                      ) : (
                        <Square
                          className="h-3.5 w-3.5"
                          strokeWidth={2.5}
                          fill="currentColor"
                        />
                      )}
                    </button>
                  ) : primaryAction === "resume" ? (
                    <button
                      type="button"
                      onClick={onResumeInputQueue}
                      disabled={!isModelSelectionReady || !isPermissionModeReady}
                      className="home-send-button disabled:opacity-40 disabled:grayscale"
                      title={sendTitle}
                      aria-label={sendTitle}
                    >
                      <Play className="h-4 w-4" fill="currentColor" strokeWidth={2} />
                    </button>
                  ) : (
                    <button
                      type="submit"
                      disabled={disabled}
                      aria-label={sendTitle}
                      aria-busy={isSubmitPending || hasUploadingImages}
                      className={cn(
                        "home-send-button disabled:opacity-40",
                        modelBlocksSubmission && "grayscale",
                        (isSubmitPending || hasUploadingImages) && "cursor-wait",
                      )}
                      title={sendTitle}
                    >
                      {isSubmitPending || hasUploadingImages ? (
                        <Loader2
                          className="h-4 w-4 animate-spin"
                          strokeWidth={2.25}
                        />
                      ) : (
                        <svg
                          aria-hidden="true"
                          className="icon"
                          fill="none"
                          height="18"
                          stroke="currentColor"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth="1.8"
                          viewBox="0 0 24 24"
                          width="18"
                        >
                          <path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z" />
                          <path d="m21.854 2.147-10.94 10.939" />
                        </svg>
                      )}
                    </button>
                  )}
                </div>
              </div>
            </div>
            {showWorkspacePicker ? (
              <WorkspacePickerBar
                projects={workspaceProjects}
                selectedProject={workspaceSelectedProject}
                forceOpen={workspaceMenuForceOpen}
                onForceOpenConsumed={() => setWorkspaceMenuForceOpen(false)}
                onSelectProject={(project) => onSelectWorkspaceProject?.(project)}
                onSelectNone={() => onSelectWorkspaceNone?.()}
                onCreateProject={() => onCreateWorkspaceProject?.()}
              />
            ) : null}
          </form>
        ) : null}
      </div>
    </div>
  );
}
