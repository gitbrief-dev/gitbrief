import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertCircle,
  Clock,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitFork,
  Globe,
  Loader2,
  Trash2,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import type { CloneRequest_Deserialize, RepoSummary } from "../../generated/bindings";
import { formatGraphError } from "./api";
import { formatRelativeTime } from "./graphLayout";
import { deriveRepoFolderName } from "./recentRepos";
import type { RecentRepoEntry } from "./types";

export interface WelcomeRepoHubProps {
  recentRepos: RecentRepoEntry[];
  pendingRepo?: RepoSummary | null;
  tauriActive: boolean;
  onOpenRepo: ((path: string) => Promise<void>) | ((path: string) => void);
  onCloneRepo:
    | ((request: CloneRequest_Deserialize) => Promise<void>)
    | ((request: CloneRequest_Deserialize) => void);
  onRemoveRecentRepo: (path: string) => void;
  onPickDirectory?: (() => Promise<string | null>) | (() => Promise<void>) | (() => void);
  externalError?: string | null;
  onClearExternalError?: () => void;
}

export function WelcomeRepoHub({
  recentRepos,
  pendingRepo,
  tauriActive,
  onOpenRepo,
  onCloneRepo,
  onRemoveRecentRepo,
  onPickDirectory,
  externalError,
  onClearExternalError,
}: WelcomeRepoHubProps) {
  const [localPath, setLocalPath] = useState(pendingRepo?.path ?? "");
  const [openingPath, setOpeningPath] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const [cloneUrl, setCloneUrl] = useState("");
  const [cloneDestDir, setCloneDestDir] = useState("");
  const [cloneFolderName, setCloneFolderName] = useState("");
  const [cloning, setCloning] = useState(false);
  const [cloneError, setCloneError] = useState<string | null>(null);

  const derivedFolder = deriveRepoFolderName(cloneUrl);

  async function pickFolderViaDialog(): Promise<string | null> {
    if (!tauriActive) {
      return null;
    }
    const selected = await openDialog({ directory: true, multiple: false });
    return typeof selected === "string" && selected.trim() ? selected.trim() : null;
  }

  async function handlePickLocalRepo() {
    setLocalError(null);
    onClearExternalError?.();
    if (onPickDirectory) {
      const picked = await onPickDirectory();
      if (typeof picked === "string" && picked.trim()) {
        setLocalPath(picked.trim());
      }
      return;
    }
    if (!tauriActive) {
      setLocalError(
        "フォルダ選択ダイアログは Tauri デスクトップ起動時に利用できます。パスを直接入力してください。",
      );
      return;
    }
    const picked = await pickFolderViaDialog();
    if (picked) {
      setLocalPath(picked);
      await executeOpenRepo(picked);
    }
  }

  async function handlePickCloneDestination() {
    setCloneError(null);
    if (!tauriActive) {
      setCloneError(
        "保存先フォルダ選択ダイアログは Tauri デスクトップ起動時に利用できます。パスを直接入力してください。",
      );
      return;
    }
    const picked = await pickFolderViaDialog();
    if (picked) {
      setCloneDestDir(picked);
    }
  }

  async function executeOpenRepo(rawPath: string) {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      setLocalError("リポジトリのパスを入力してください。");
      return;
    }
    setLocalError(null);
    onClearExternalError?.();
    setOpeningPath(trimmed);
    try {
      await onOpenRepo(trimmed);
    } catch (err) {
      setLocalError(formatGraphError(err));
    } finally {
      setOpeningPath(null);
    }
  }

  async function handleLocalSubmit(e: FormEvent) {
    e.preventDefault();
    await executeOpenRepo(localPath);
  }

  async function handleCloneSubmit(e: FormEvent) {
    e.preventDefault();
    const url = cloneUrl.trim();
    const destinationDir = cloneDestDir.trim();
    const folderName = cloneFolderName.trim();

    if (!url) {
      setCloneError("クローン元のリポジトリ URL を入力してください。");
      return;
    }
    if (!destinationDir) {
      setCloneError("保存先ディレクトリを指定してください。");
      return;
    }

    setCloneError(null);
    onClearExternalError?.();
    setCloning(true);
    try {
      await onCloneRepo({
        url,
        destination_dir: destinationDir,
        folder_name: folderName.length > 0 ? folderName : null,
      });
    } catch (err) {
      setCloneError(formatGraphError(err));
    } finally {
      setCloning(false);
    }
  }

  const activeOpenError = localError ?? externalError ?? null;

  return (
    <section
      aria-label="リポジトリ スタートハブ"
      className="flex flex-1 flex-col items-center justify-start overflow-y-auto bg-[var(--gb-bg)] px-6 py-8 text-[var(--gb-fg)]"
    >
      <div className="w-full max-w-5xl space-y-6">
        {/* Hero Header */}
        <div className="flex flex-col gap-2 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)]/90 px-6 py-5 shadow-lg">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-[var(--gb-teal)]/35 bg-[var(--gb-teal)]/15">
              <GitFork className="h-5 w-5 text-[var(--gb-teal)]" />
            </div>
            <div>
              <h1 className="text-base font-semibold tracking-tight text-[var(--gb-fg)]">
                リポジトリを開いて GitBrief を始める
              </h1>
              <p className="text-xs text-[var(--gb-muted)]">
                ローカルの Git
                リポジトリを開くか、リモートからクローンすると実コミットグラフとモジュール Diff
                を表示します。
              </p>
            </div>
          </div>

          {pendingRepo && !tauriActive && (
            <div className="mt-2 flex items-center gap-2 rounded-md border border-[var(--gb-amber)]/35 bg-[var(--gb-amber)]/10 px-3 py-2 text-xs text-[var(--gb-amber)]">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>
                選択中リポジトリ <span className="font-mono font-semibold">{pendingRepo.name}</span>
                （<span className="font-mono">{pendingRepo.path}</span>）の履歴は Tauri
                デスクトップ起動時に読み込まれます。
              </span>
            </div>
          )}
        </div>

        {/* Two-column Hub Grid */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Left Column: Open Local Repo + Recent Repos */}
          <div className="flex flex-col gap-5">
            <div className="rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] p-5 shadow-md">
              <div className="mb-3 flex items-center gap-2">
                <FolderOpen className="h-4 w-4 text-[var(--gb-primary)]" />
                <h2 className="text-sm font-semibold text-[var(--gb-fg)]">
                  ローカルリポジトリを開く
                </h2>
              </div>

              <form onSubmit={(e) => void handleLocalSubmit(e)} className="space-y-3">
                <div>
                  <label
                    htmlFor="welcome-local-repo-path"
                    className="mb-1 block text-[11px] font-medium text-[var(--gb-muted)]"
                  >
                    リポジトリパス
                  </label>
                  <div className="flex gap-2">
                    <input
                      id="welcome-local-repo-path"
                      type="text"
                      value={localPath}
                      onChange={(e) => setLocalPath(e.target.value)}
                      placeholder="/Users/you/repos/owner/project"
                      className="min-w-0 flex-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] px-3 py-2 font-mono text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)]/70 outline-none focus:border-[var(--gb-primary)]"
                    />
                    <button
                      type="button"
                      onClick={() => void handlePickLocalRepo()}
                      disabled={openingPath !== null}
                      className="shrink-0 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-2 text-xs font-medium text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)] disabled:opacity-50"
                    >
                      フォルダ選択…
                    </button>
                  </div>
                </div>

                {activeOpenError && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-md border border-[var(--gb-error)]/40 bg-[var(--gb-error)]/10 px-3 py-2 text-xs text-[var(--gb-error)]"
                  >
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{activeOpenError}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={openingPath !== null || localPath.trim().length === 0}
                  className="flex w-full items-center justify-center gap-2 rounded-md bg-[var(--gb-primary)] px-4 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {openingPath !== null && openingPath === localPath.trim() ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>開いています...</span>
                    </>
                  ) : (
                    <>
                      <FolderGit2 className="h-3.5 w-3.5" />
                      <span>ローカルリポジトリを開く</span>
                    </>
                  )}
                </button>
              </form>
            </div>

            {/* Recent Repositories */}
            <div className="flex-1 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] p-5 shadow-md">
              <div className="mb-3 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Clock className="h-4 w-4 text-[var(--gb-teal)]" />
                  <h2 className="text-sm font-semibold text-[var(--gb-fg)]">
                    最近開いたリポジトリ
                  </h2>
                </div>
                <span className="font-mono text-[11px] text-[var(--gb-muted)]">
                  {recentRepos.length} 件
                </span>
              </div>

              {recentRepos.length === 0 ? (
                <div className="rounded-lg border border-dashed border-[var(--gb-border)] bg-[var(--gb-bg)]/50 px-4 py-6 text-center text-xs text-[var(--gb-muted)]">
                  最近開いたリポジトリはまだありません
                </div>
              ) : (
                <ul className="space-y-1.5" aria-label="最近開いたリポジトリ一覧">
                  {recentRepos.map((entry) => {
                    const isOpeningThis = openingPath === entry.path;
                    return (
                      <li
                        key={entry.path}
                        className="group flex items-center gap-2 rounded-lg border border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/60 p-1.5 transition-colors hover:border-[var(--gb-primary)]/60 hover:bg-[var(--gb-elevated)]/70"
                      >
                        <button
                          type="button"
                          onClick={() => void executeOpenRepo(entry.path)}
                          disabled={openingPath !== null}
                          className="flex min-w-0 flex-1 items-center justify-between gap-3 rounded px-2 py-1.5 text-left disabled:opacity-60"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-xs font-semibold text-[var(--gb-fg)]">
                                {entry.name}
                              </span>
                              {entry.headBranch && (
                                <span className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--gb-teal)]">
                                  <GitBranch className="h-2.5 w-2.5" />
                                  {entry.headBranch}
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--gb-muted)]">
                              {entry.path}
                            </div>
                          </div>
                          <span className="shrink-0 font-mono text-[10.5px] text-[var(--gb-muted)]">
                            {isOpeningThis ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--gb-primary)]" />
                            ) : (
                              formatRelativeTime(entry.lastOpenedAt)
                            )}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onRemoveRecentRepo(entry.path)}
                          aria-label={`履歴から削除: ${entry.name}`}
                          title="履歴から削除"
                          className="shrink-0 rounded p-1.5 text-[var(--gb-muted)] transition-colors hover:bg-[var(--gb-error)]/15 hover:text-[var(--gb-error)]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          {/* Right Column: Clone from Remote */}
          <div className="rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] p-5 shadow-md">
            <div className="mb-3 flex items-center gap-2">
              <Globe className="h-4 w-4 text-[var(--gb-purple)]" />
              <h2 className="text-sm font-semibold text-[var(--gb-fg)]">リモートからクローン</h2>
            </div>

            <form onSubmit={(e) => void handleCloneSubmit(e)} className="space-y-4">
              <div>
                <label
                  htmlFor="welcome-clone-url"
                  className="mb-1 block text-[11px] font-medium text-[var(--gb-muted)]"
                >
                  リポジトリ URL (HTTPS / SSH)
                </label>
                <input
                  id="welcome-clone-url"
                  type="text"
                  value={cloneUrl}
                  onChange={(e) => setCloneUrl(e.target.value)}
                  placeholder="https://github.com/owner/repo.git"
                  disabled={cloning}
                  className="w-full rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] px-3 py-2 font-mono text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)]/70 outline-none focus:border-[var(--gb-primary)] disabled:opacity-60"
                />
              </div>

              <div>
                <label
                  htmlFor="welcome-clone-dest"
                  className="mb-1 block text-[11px] font-medium text-[var(--gb-muted)]"
                >
                  保存先ディレクトリ
                </label>
                <div className="flex gap-2">
                  <input
                    id="welcome-clone-dest"
                    type="text"
                    value={cloneDestDir}
                    onChange={(e) => setCloneDestDir(e.target.value)}
                    placeholder="/Users/you/repos/owner"
                    disabled={cloning}
                    className="min-w-0 flex-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] px-3 py-2 font-mono text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)]/70 outline-none focus:border-[var(--gb-primary)] disabled:opacity-60"
                  />
                  <button
                    type="button"
                    onClick={() => void handlePickCloneDestination()}
                    disabled={cloning}
                    className="shrink-0 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-2 text-xs font-medium text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)] disabled:opacity-50"
                  >
                    参照…
                  </button>
                </div>
              </div>

              <div>
                <label
                  htmlFor="welcome-clone-folder"
                  className="mb-1 block text-[11px] font-medium text-[var(--gb-muted)]"
                >
                  フォルダ名（任意）
                </label>
                <input
                  id="welcome-clone-folder"
                  type="text"
                  value={cloneFolderName}
                  onChange={(e) => setCloneFolderName(e.target.value)}
                  placeholder={derivedFolder ? `${derivedFolder}（URL から自動決定）` : "自動"}
                  disabled={cloning}
                  className="w-full rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] px-3 py-2 font-mono text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)]/70 outline-none focus:border-[var(--gb-primary)] disabled:opacity-60"
                />
                {cloneDestDir.trim() && (cloneFolderName.trim() || derivedFolder) && (
                  <p className="mt-1 truncate font-mono text-[10.5px] text-[var(--gb-muted)]">
                    作成先: {cloneDestDir.trim().replace(/[\\/]+$/, "")}/
                    {cloneFolderName.trim() || derivedFolder}
                  </p>
                )}
              </div>

              {cloneError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-[var(--gb-error)]/40 bg-[var(--gb-error)]/10 px-3 py-2 text-xs text-[var(--gb-error)]"
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{cloneError}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={cloning}
                className="flex w-full items-center justify-center gap-2 rounded-md bg-[var(--gb-teal)] px-4 py-2 text-xs font-semibold text-[#081312] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {cloning ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>クローン中...</span>
                  </>
                ) : (
                  <>
                    <Globe className="h-3.5 w-3.5" />
                    <span>クローンして開く</span>
                  </>
                )}
              </button>
            </form>
          </div>
        </div>
      </div>
    </section>
  );
}
