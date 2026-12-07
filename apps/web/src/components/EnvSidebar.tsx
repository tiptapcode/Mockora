'use client';

import {
  compareFoldersByOrder,
  createDefaultProtocols,
  type EnvironmentDefinition,
  type ProtocolWorkspaceKind,
  type RouteDefinition,
  type RuntimeStatus,
  type Workspace
} from '@mockora/shared';
import {
  decodeFolderDrag,
  encodeFolderDrag,
  FOLDER_DRAG_TYPE,
  isFolderDrag,
  moveFolderBy,
  planFolderDrop
} from '@/lib/folder-order';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent
} from 'react';
import { placeholderCount } from '@/lib/openapi-import';
import { RouteSearch } from './RouteSearch';
import { ContextMenu, type ContextMenuItem } from './ui/ContextMenu';
import { FloatingPanel } from './ui/FloatingPanel';

const REST_KINDS = [
  { id: 'http', label: 'HTTP route' },
  { id: 'script', label: 'Script route' },
  { id: 'forward', label: 'Forward + mutate' },
  { id: 'crud', label: 'CRUD route' },
  { id: 'ws', label: 'WebSocket route' },
  { id: 'file', label: 'File route' }
] as const;

const PROTOCOL_KINDS: {
  id: ProtocolWorkspaceKind;
  label: string;
  chip: string;
  addLabel: string;
}[] = [
  { id: 'graphql', label: 'GraphQL', chip: 'GQL', addLabel: 'GraphQL operation' },
  { id: 'soap', label: 'SOAP', chip: 'SOAP', addLabel: 'SOAP operation' },
  { id: 'grpc', label: 'gRPC', chip: 'gRPC', addLabel: 'gRPC method' }
];

function modeOf(route: RouteDefinition) {
  return route.responses[0]?.mode ?? 'static';
}

function methodClass(method: string) {
  return method.toLowerCase();
}

function RouteTitle({ route }: { route: RouteDefinition }) {
  const placeholders = placeholderCount(route);
  return (
    <>
      <div className="title">
        <span className={`method-chip ${methodClass(route.method)}`}>
          {route.method}
        </span>
        <span className="title-path">{route.path}</span>
        {placeholders ? (
          <span
            className="route-flag"
            role="img"
            aria-label="Response body not in spec — fill it in"
            title="Response body not in spec — fill it in"
          >
            TBD
          </span>
        ) : null}
      </div>
      <div className="meta">
        {route.type} · {modeOf(route)} · {route.responses.length} resp
        {route.enabled === false ? ' · off' : ''}
      </div>
    </>
  );
}

function envSummary(env: EnvironmentDefinition) {
  const p = env.protocols ?? createDefaultProtocols();
  const parts = [
    `${env.routes.length} REST`,
    p.graphql.enabled ? `${p.graphql.operations.length} GQL` : null,
    p.soap.enabled ? `${p.soap.operations.length} SOAP` : null,
    p.grpc.enabled ? `${p.grpc.methods.length} gRPC` : null
  ].filter(Boolean);
  return parts.join(' · ');
}

function EnvSidebarImpl(props: {
  environments: EnvironmentDefinition[];
  statuses: RuntimeStatus[];
  selectedEnvId: string | null;
  selectedRouteId: string | null;
  selectedProtocol: ProtocolWorkspaceKind | null;
  selectedProtocolItemId: string | null;
  selectedWorkspace: Workspace | null;
  selectedEnv: EnvironmentDefinition | null;
  onSelectEnv: (id: string) => void;
  onSelectRoute: (id: string) => void;
  onSelectProtocol: (kind: ProtocolWorkspaceKind, itemId?: string | null) => void;
  onAddRoute: (
    kind: 'http' | 'script' | 'forward' | 'crud' | 'ws' | 'file'
  ) => void;
  onAddProtocol: (kind: ProtocolWorkspaceKind) => void;
  onAddFolder: () => void;
  onDeleteFolder: (folderId: string) => void;
  /** U6: rename a folder (menu, double-click or F2). */
  onRenameFolder?: (envId: string, folderId: string, name: string) => void;
  /** U3: whether the Studio may edit this environment (role, shares included). */
  canEdit?: (envId: string) => boolean;
  onReorderFolders: (envId: string, orderedFolderIds: string[]) => void;
  onDeleteEnv: (envId: string) => void;
  onRenameEnv: (envId: string, name: string) => void;
  onReorderEnvs: (orderedIds: string[]) => void;
  onDuplicateRoute: (routeId: string, targetEnvId?: string) => void;
  onToggleRoute: (routeId: string) => void;
  onDeleteRoute: (routeId: string) => void;
  onCopyRoutePath: (routeId: string) => void;
  onCopyRouteCurl: (routeId: string) => void;
  onCreateEnvironment?: () => void;
  createEnvDisabled?: boolean;
  /** why New env is disabled (e.g. viewer access) */
  createEnvHint?: string;
  /** SH-4: Share… / Copy link on folder and environment menus. */
  onShare?: (target: { type: 'environment' | 'folder'; envId: string; folderId?: string }) => void;
  onCopyLink?: (target: { envId: string; folderId?: string }) => void;
  /** SH-4: the folder a deep link points at (highlighted and scrolled into view). */
  linkedFolderId?: string | null;
  onOpenSearchHit: (hit: {
    routeId: string;
    environmentId: string;
    method: string;
    path: string;
  }) => void;
}) {
  const {
    environments,
    statuses,
    selectedEnvId,
    selectedRouteId,
    selectedProtocol,
    selectedProtocolItemId,
    selectedWorkspace,
    selectedEnv
  } = props;

  const [mockMenuOpen, setMockMenuOpen] = useState(false);
  const mockMenuRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [editingEnvId, setEditingEnvId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [dragEnvId, setDragEnvId] = useState<string | null>(null);
  const [dropEnvId, setDropEnvId] = useState<string | null>(null);
  const [dragFolder, setDragFolder] = useState<{
    envId: string;
    folderId: string;
  } | null>(null);
  const [dropFolderId, setDropFolderId] = useState<string | null>(null);
  const [routeMenuId, setRouteMenuId] = useState<string | null>(null);
  const [dupTargetOpen, setDupTargetOpen] = useState(false);
  const routeMenuRef = useRef<HTMLDivElement | null>(null);
  /** SH-4: right-click / ⋯ menu on an environment or folder row. */
  const [treeMenu, setTreeMenu] = useState<{
    envId: string;
    folderId?: string;
    x: number;
    y: number;
  } | null>(null);
  const closeTreeMenu = useCallback(() => setTreeMenu(null), []);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  /** U6: the folder being renamed inline. */
  const [editingFolder, setEditingFolder] = useState<{ envId: string; folderId: string } | null>(null);
  const [folderName, setFolderName] = useState('');
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const editable = (envId: string) => (props.canEdit ? props.canEdit(envId) : true);
  const startFolderRename = (envId: string, folderId: string, name: string) => {
    if (!props.onRenameFolder || !editable(envId)) return;
    setEditingFolder({ envId, folderId });
    setFolderName(name);
  };
  const commitFolderRename = () => {
    if (!editingFolder) return;
    props.onRenameFolder?.(editingFolder.envId, editingFolder.folderId, folderName);
    setEditingFolder(null);
  };

  useEffect(() => {
    if (!selectedEnvId) return;
    setExpanded((prev) =>
      prev[selectedEnvId] ? prev : { ...prev, [selectedEnvId]: true }
    );
  }, [selectedEnvId]);

  useEffect(() => {
    if (editingEnvId) renameInputRef.current?.focus();
  }, [editingEnvId]);

  useEffect(() => {
    if (editingFolder) {
      folderInputRef.current?.focus();
      folderInputRef.current?.select();
    }
  }, [editingFolder]);

  // SH-4: bring a linked folder into view once its environment is open
  const linkedFolderId = props.linkedFolderId ?? null;
  useEffect(() => {
    if (!linkedFolderId) return;
    const el = [...(treeRef.current?.querySelectorAll<HTMLElement>('[data-folder-id]') ?? [])].find(
      (node) => node.dataset.folderId === linkedFolderId
    );
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [linkedFolderId, selectedEnvId, expanded]);

  const openTreeMenu = (
    e: ReactMouseEvent,
    target: { envId: string; folderId?: string }
  ) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === 'contextmenu') {
      setTreeMenu({ ...target, x: e.clientX, y: e.clientY });
    } else {
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      setTreeMenu({ ...target, x: r.left, y: r.bottom + 2 });
    }
  };

  const treeMenuItems = (): ContextMenuItem[] => {
    if (!treeMenu) return [];
    const env = environments.find((x) => x.id === treeMenu.envId);
    if (!env) return [];
    const { envId, folderId } = treeMenu;
    const items: ContextMenuItem[] = [];
    if (props.onShare) {
      items.push({
        id: 'share',
        label: 'Share…',
        onSelect: () =>
          props.onShare!(folderId ? { type: 'folder', envId, folderId } : { type: 'environment', envId })
      });
    }
    if (props.onCopyLink) {
      items.push({ id: 'copy-link', label: 'Copy link', onSelect: () => props.onCopyLink!({ envId, folderId }) });
    }
    if (!editable(envId)) return items;
    if (folderId) {
      const folder = (env.folders ?? []).find((f) => f.id === folderId);
      if (props.onRenameFolder && folder) {
        items.push({ id: 'rename', label: 'Rename', onSelect: () => startFolderRename(envId, folderId, folder.name) });
      }
      if (envId === selectedEnvId) {
        items.push({ id: 'delete', label: 'Delete folder', danger: true, onSelect: () => props.onDeleteFolder(folderId) });
      }
    } else {
      items.push({
        id: 'rename',
        label: 'Rename',
        onSelect: () => {
          setEditingEnvId(envId);
          setEditName(env.name);
        }
      });
      items.push({ id: 'delete', label: 'Delete environment', danger: true, onSelect: () => props.onDeleteEnv(envId) });
    }
    return items;
  };

  useEffect(() => {
    if (!mockMenuOpen) return;
    const onPointer = (e: MouseEvent) => {
      // the panel lives in a portal (issue 4), so it is outside the ref
      if (!mockMenuRef.current?.contains(e.target as Node) && !(e.target as Element).closest?.('.route-add-panel')) {
        setMockMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMockMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [mockMenuOpen]);

  useEffect(() => {
    if (!routeMenuId) return;
    const onPointer = (e: MouseEvent) => {
      if (!routeMenuRef.current?.contains(e.target as Node) && !(e.target as Element).closest?.('.route-kebab-panel')) {
        setRouteMenuId(null);
        setDupTargetOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setRouteMenuId(null);
        setDupTargetOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [routeMenuId]);

  const protocols = selectedEnv?.protocols ?? createDefaultProtocols();
  const otherEnvs = useMemo(
    () => environments.filter((e) => e.id !== selectedEnvId),
    [environments, selectedEnvId]
  );

  const openEnv = (envId: string) => {
    props.onSelectEnv(envId);
    setExpanded((prev) => ({ ...prev, [envId]: true }));
  };

  const toggleEnv = (envId: string, e: ReactMouseEvent) => {
    e.stopPropagation();
    setExpanded((prev) => ({ ...prev, [envId]: !prev[envId] }));
  };

  const selectRoute = (envId: string, routeId: string) => {
    if (envId !== selectedEnvId) props.onSelectEnv(envId);
    props.onSelectRoute(routeId);
  };

  const selectProtocol = (
    envId: string,
    kind: ProtocolWorkspaceKind,
    itemId?: string | null
  ) => {
    if (envId !== selectedEnvId) props.onSelectEnv(envId);
    props.onSelectProtocol(kind, itemId);
  };

  const commitRename = () => {
    if (!editingEnvId) return;
    const name = editName.trim();
    if (name) props.onRenameEnv(editingEnvId, name);
    setEditingEnvId(null);
  };

  const onEnvDragStart = (envId: string, e: React.DragEvent) => {
    setDragEnvId(envId);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', envId);
  };

  const onEnvDragOver = (envId: string, e: React.DragEvent) => {
    // FD-2: a folder drag is not an environment drag
    if (isFolderDrag(e.dataTransfer.types)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dropEnvId !== envId) setDropEnvId(envId);
  };

  const onEnvDrop = (targetId: string, e: React.DragEvent) => {
    e.preventDefault();
    // FD-3: a folder dropped outside its own folder list changes nothing
    if (isFolderDrag(e.dataTransfer.types)) {
      setDragFolder(null);
      setDropFolderId(null);
      return;
    }
    const sourceId = dragEnvId || e.dataTransfer.getData('text/plain');
    setDragEnvId(null);
    setDropEnvId(null);
    if (!sourceId || sourceId === targetId) return;
    const ids = environments.map((env) => env.id);
    const from = ids.indexOf(sourceId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    const next = [...ids];
    next.splice(from, 1);
    next.splice(to, 0, sourceId);
    props.onReorderEnvs(next);
  };

  const onFolderDragStart = (envId: string, folderId: string, e: React.DragEvent) => {
    e.stopPropagation();
    setDragFolder({ envId, folderId });
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(FOLDER_DRAG_TYPE, encodeFolderDrag({ envId, folderId }));
  };

  const onFolderDragOver = (envId: string, folderId: string, e: React.DragEvent) => {
    if (!isFolderDrag(e.dataTransfer.types)) return;
    e.stopPropagation();
    // FD-3: only folders of the same environment accept the drop
    if (dragFolder && dragFolder.envId !== envId) {
      e.dataTransfer.dropEffect = 'none';
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dropFolderId !== folderId) setDropFolderId(folderId);
  };

  const onFolderDrop = (envId: string, folderIds: string[], folderId: string, e: React.DragEvent) => {
    if (!isFolderDrag(e.dataTransfer.types)) return;
    e.preventDefault();
    e.stopPropagation();
    const drag = dragFolder ?? decodeFolderDrag(e.dataTransfer.getData(FOLDER_DRAG_TYPE));
    setDragFolder(null);
    setDropFolderId(null);
    const next = planFolderDrop(drag, { envId, folderId }, folderIds);
    if (next) props.onReorderFolders(envId, next);
  };

  /** FD-6 / X30: keyboard alternative to dragging. */
  const moveFolder = (envId: string, folderIds: string[], folderId: string, delta: -1 | 1) => {
    const next = moveFolderBy(folderIds, folderId, delta);
    if (next) props.onReorderFolders(envId, next);
  };

  return (
    <aside className="panel sidebar">
      <div className="panel-hd panel-hd-split">
        <h2>Environments</h2>
        <div className="panel-hd-actions">
          {props.onCreateEnvironment ? (
            <button
              type="button"
              className="btn ghost sm"
              onClick={props.onCreateEnvironment}
              disabled={props.createEnvDisabled}
              title={props.createEnvDisabled ? props.createEnvHint : undefined}
            >
              New env
            </button>
          ) : null}
          {selectedEnv && editable(selectedEnv.id) ? (
            <>
              <button
                type="button"
                className="btn ghost sm"
                onClick={props.onAddFolder}
              >
                Folder
              </button>
              <div className="route-add-menu" ref={mockMenuRef}>
                <button
                  type="button"
                  className="btn ghost sm"
                  aria-expanded={mockMenuOpen}
                  aria-haspopup="menu"
                  onClick={() => setMockMenuOpen((v) => !v)}
                >
                  + Add
                </button>
                {mockMenuOpen ? (
                  <FloatingPanel anchorRef={mockMenuRef} className="route-add-panel" role="menu">
                    <div className="chrome-menu-label" role="presentation">
                      REST
                    </div>
                    {REST_KINDS.map((kind) => (
                      <button
                        key={kind.id}
                        type="button"
                        className="chrome-menu-item"
                        role="menuitem"
                        onClick={() => {
                          setMockMenuOpen(false);
                          props.onAddRoute(kind.id);
                        }}
                      >
                        {kind.label}
                      </button>
                    ))}
                    <div className="chrome-menu-label" role="presentation">
                      Protocols
                    </div>
                    {PROTOCOL_KINDS.map((kind) => {
                      const enabled =
                        kind.id === 'graphql'
                          ? protocols.graphql.enabled
                          : kind.id === 'soap'
                            ? protocols.soap.enabled
                            : protocols.grpc.enabled;
                      return (
                        <button
                          key={kind.id}
                          type="button"
                          className="chrome-menu-item"
                          role="menuitem"
                          onClick={() => {
                            setMockMenuOpen(false);
                            props.onAddProtocol(kind.id);
                          }}
                        >
                          {enabled ? kind.addLabel : `Set up ${kind.label}`}
                        </button>
                      );
                    })}
                  </FloatingPanel>
                ) : null}
              </div>
            </>
          ) : null}
        </div>
      </div>

      <RouteSearch
        workspaceId={selectedWorkspace?.id ?? null}
        onOpen={props.onOpenSearchHit}
      />

      <div className="env-tree" role="tree" ref={treeRef}>
        {environments.length === 0 ? (
          <div className="folder-empty">No environments yet</div>
        ) : (
          environments.map((env) => {
            const st = statuses.find((s) => s.environmentId === env.id);
            const isSelected = env.id === selectedEnvId;
            const isOpen = Boolean(expanded[env.id]);
            const p = env.protocols ?? createDefaultProtocols();
            const ungrouped = env.routes.filter(
              (r) =>
                !r.folderId ||
                !(env.folders ?? []).some((f) => f.id === r.folderId)
            );
            const isEditing = editingEnvId === env.id;
            // U3: edit controls only where a save would be allowed
            const canEditHere = isSelected && editable(env.id);

            return (
              <div
                key={env.id}
                className={`env-tree-node${isSelected ? ' is-selected' : ''}${
                  isOpen ? ' is-open' : ''
                }${dropEnvId === env.id && dragEnvId !== env.id ? ' is-drop-target' : ''}${
                  dragEnvId === env.id ? ' is-dragging' : ''
                }`}
                role="treeitem"
                aria-expanded={isOpen}
                draggable={!isEditing}
                onDragStart={(e) => onEnvDragStart(env.id, e)}
                onDragOver={(e) => onEnvDragOver(env.id, e)}
                onDragLeave={() => {
                  if (dropEnvId === env.id) setDropEnvId(null);
                }}
                onDrop={(e) => onEnvDrop(env.id, e)}
                onDragEnd={() => {
                  setDragEnvId(null);
                  setDropEnvId(null);
                }}
              >
                <div
                  className="env-tree-row"
                  onContextMenu={(e) => {
                    if (!isEditing) openTreeMenu(e, { envId: env.id });
                  }}
                >
                  <button
                    type="button"
                    className="env-tree-chevron"
                    aria-label={isOpen ? 'Collapse' : 'Expand'}
                    onClick={(e) => toggleEnv(env.id, e)}
                  >
                    {isOpen ? '▾' : '▸'}
                  </button>
                  {isEditing ? (
                    <input
                      ref={renameInputRef}
                      className="env-rename-input"
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitRename();
                        }
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          setEditingEnvId(null);
                        }
                      }}
                      onClick={(e) => e.stopPropagation()}
                    />
                  ) : (
                    <button
                      type="button"
                      className={`list-item env-tree-env ${isSelected ? 'active' : ''}`}
                      onClick={() => openEnv(env.id)}
                      onDoubleClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (!editable(env.id)) return;
                        setEditingEnvId(env.id);
                        setEditName(env.name);
                      }}
                      title={editable(env.id) ? 'Double-click to rename' : undefined}
                    >
                      <div className="title">
                        {st?.running ? (
                          <span className="pulse-dot" aria-hidden />
                        ) : null}
                        {env.name}
                      </div>
                      <div className="meta">
                        :{env.port} · {envSummary(env)}
                      </div>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn icon-btn tree-more-btn"
                    title={`More actions for “${env.name}”`}
                    aria-label={`More actions for environment ${env.name}`}
                    aria-haspopup="menu"
                    aria-expanded={treeMenu?.envId === env.id && !treeMenu.folderId}
                    onClick={(e) => openTreeMenu(e, { envId: env.id })}
                  >
                    ⋯
                  </button>
                  {editable(env.id) ? (
                    <button
                      className="btn icon-btn danger-quiet"
                      title={`Delete “${env.name}”`}
                      aria-label={`Delete environment ${env.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        props.onDeleteEnv(env.id);
                      }}
                    >
                      ×
                    </button>
                  ) : null}
                </div>

                {isOpen ? (
                  <div className="env-tree-children" role="group">
                    <div className="env-tree-branch">
                      <div className="folder-title-row sidebar-section-row">
                        <div className="folder-title sidebar-section-label">
                          REST
                        </div>
                        {canEditHere ? (
                          <button
                            type="button"
                            className="btn ghost sm"
                            title="Add REST route"
                            onClick={() => props.onAddRoute('http')}
                          >
                            +
                          </button>
                        ) : null}
                      </div>

                      {(env.folders ?? []).map((folder, folderIndex, all) => {
                        const routes = env.routes.filter(
                          (r) => r.folderId === folder.id
                        );
                        const folderIds = all.map((f) => f.id);
                        return (
                          <div
                            key={folder.id}
                            className={`folder-block${
                              linkedFolderId === folder.id ? ' is-linked' : ''
                            }${
                              dropFolderId === folder.id &&
                              dragFolder?.folderId !== folder.id
                                ? ' is-drop-target'
                                : ''
                            }${dragFolder?.folderId === folder.id ? ' is-dragging' : ''}`}
                            data-folder-id={folder.id}
                            onDragOver={(e) => onFolderDragOver(env.id, folder.id, e)}
                            onDragLeave={() => {
                              if (dropFolderId === folder.id) setDropFolderId(null);
                            }}
                            onDrop={(e) => onFolderDrop(env.id, folderIds, folder.id, e)}
                          >
                            <div
                              className="folder-title-row"
                              draggable={canEditHere && !editingFolder}
                              onDragStart={(e) => onFolderDragStart(env.id, folder.id, e)}
                              onDragEnd={(e) => {
                                e.stopPropagation();
                                setDragFolder(null);
                                setDropFolderId(null);
                              }}
                              tabIndex={isSelected ? 0 : undefined}
                              aria-label={`Folder ${folder.name}`}
                              aria-current={linkedFolderId === folder.id ? 'true' : undefined}
                              onContextMenu={(e) => openTreeMenu(e, { envId: env.id, folderId: folder.id })}
                              onKeyDown={(e) => {
                                if (e.key === 'F2' && e.target === e.currentTarget) {
                                  e.preventDefault();
                                  startFolderRename(env.id, folder.id, folder.name);
                                  return;
                                }
                                if (!canEditHere || !e.altKey) return;
                                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  moveFolder(env.id, folderIds, folder.id, e.key === 'ArrowUp' ? -1 : 1);
                                }
                              }}
                            >
                              {editingFolder?.folderId === folder.id && editingFolder.envId === env.id ? (
                                <input
                                  ref={folderInputRef}
                                  className="env-rename-input folder-rename-input"
                                  aria-label={`Rename folder ${folder.name}`}
                                  value={folderName}
                                  onChange={(e) => setFolderName(e.target.value)}
                                  onBlur={commitFolderRename}
                                  onKeyDown={(e) => {
                                    e.stopPropagation();
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      commitFolderRename();
                                    }
                                    if (e.key === 'Escape') {
                                      e.preventDefault();
                                      setEditingFolder(null);
                                    }
                                  }}
                                />
                              ) : (
                                <div
                                  className="folder-title"
                                  title={props.onRenameFolder && editable(env.id) ? 'Double-click or F2 to rename' : undefined}
                                  onDoubleClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    startFolderRename(env.id, folder.id, folder.name);
                                  }}
                                >
                                  {folder.name}
                                </div>
                              )}
                              <button
                                type="button"
                                className="btn icon-btn tree-more-btn"
                                title={`More actions for folder “${folder.name}”`}
                                aria-label={`More actions for folder ${folder.name}`}
                                aria-haspopup="menu"
                                aria-expanded={treeMenu?.folderId === folder.id}
                                onClick={(e) => openTreeMenu(e, { envId: env.id, folderId: folder.id })}
                              >
                                ⋯
                              </button>
                              {canEditHere && all.length > 1 ? (
                                <>
                                  <button
                                    type="button"
                                    className="btn icon-btn"
                                    title={`Move folder “${folder.name}” up (Alt+↑)`}
                                    aria-label={`Move folder ${folder.name} up`}
                                    disabled={folderIndex === 0}
                                    onClick={() => moveFolder(env.id, folderIds, folder.id, -1)}
                                  >
                                    ↑
                                  </button>
                                  <button
                                    type="button"
                                    className="btn icon-btn"
                                    title={`Move folder “${folder.name}” down (Alt+↓)`}
                                    aria-label={`Move folder ${folder.name} down`}
                                    disabled={folderIndex === all.length - 1}
                                    onClick={() => moveFolder(env.id, folderIds, folder.id, 1)}
                                  >
                                    ↓
                                  </button>
                                </>
                              ) : null}
                              {canEditHere ? (
                                <button
                                  className="btn icon-btn danger-quiet"
                                  title={`Delete folder “${folder.name}”`}
                                  onClick={() => props.onDeleteFolder(folder.id)}
                                >
                                  ×
                                </button>
                              ) : null}
                            </div>
                            {routes.length === 0 ? (
                              <div className="folder-empty">No routes</div>
                            ) : (
                              routes.map((route) => (
                                <RouteRow
                                  key={route.id}
                                  route={route}
                                  readOnly={!editable(env.id)}
                                  active={
                                    isSelected &&
                                    !selectedProtocol &&
                                    route.id === selectedRouteId
                                  }
                                  menuOpen={routeMenuId === route.id}
                                  menuRef={
                                    routeMenuId === route.id
                                      ? routeMenuRef
                                      : undefined
                                  }
                                  otherEnvs={otherEnvs}
                                  dupTargetOpen={
                                    routeMenuId === route.id && dupTargetOpen
                                  }
                                  onSelect={() => selectRoute(env.id, route.id)}
                                  onOpenMenu={(e) => {
                                    e.stopPropagation();
                                    setRouteMenuId((id) =>
                                      id === route.id ? null : route.id
                                    );
                                    setDupTargetOpen(false);
                                    if (env.id !== selectedEnvId) {
                                      props.onSelectEnv(env.id);
                                    }
                                  }}
                                  onDuplicate={() => {
                                    setRouteMenuId(null);
                                    props.onDuplicateRoute(route.id);
                                  }}
                                  onDuplicateTo={(targetId) => {
                                    setRouteMenuId(null);
                                    setDupTargetOpen(false);
                                    props.onDuplicateRoute(route.id, targetId);
                                  }}
                                  onToggleDupTarget={() =>
                                    setDupTargetOpen((v) => !v)
                                  }
                                  onCopyPath={() => {
                                    setRouteMenuId(null);
                                    props.onCopyRoutePath(route.id);
                                  }}
                                  onCopyCurl={() => {
                                    setRouteMenuId(null);
                                    props.onCopyRouteCurl(route.id);
                                  }}
                                  onToggle={() => {
                                    setRouteMenuId(null);
                                    props.onToggleRoute(route.id);
                                  }}
                                  onDelete={() => {
                                    setRouteMenuId(null);
                                    props.onDeleteRoute(route.id);
                                  }}
                                />
                              ))
                            )}
                          </div>
                        );
                      })}

                      {ungrouped.length > 0 ||
                      (env.folders ?? []).length === 0 ? (
                        <div className="folder-block">
                          {(env.folders ?? []).length > 0 ? (
                            <div className="folder-title">Ungrouped</div>
                          ) : null}
                          {ungrouped.length === 0 ? (
                            <div className="folder-empty">No REST routes</div>
                          ) : (
                            ungrouped.map((route) => (
                              <RouteRow
                                key={route.id}
                                route={route}
                                readOnly={!editable(env.id)}
                                active={
                                  isSelected &&
                                  !selectedProtocol &&
                                  route.id === selectedRouteId
                                }
                                menuOpen={routeMenuId === route.id}
                                menuRef={
                                  routeMenuId === route.id
                                    ? routeMenuRef
                                    : undefined
                                }
                                otherEnvs={otherEnvs}
                                dupTargetOpen={
                                  routeMenuId === route.id && dupTargetOpen
                                }
                                onSelect={() => selectRoute(env.id, route.id)}
                                onOpenMenu={(e) => {
                                  e.stopPropagation();
                                  setRouteMenuId((id) =>
                                    id === route.id ? null : route.id
                                  );
                                  setDupTargetOpen(false);
                                  if (env.id !== selectedEnvId) {
                                    props.onSelectEnv(env.id);
                                  }
                                }}
                                onDuplicate={() => {
                                  setRouteMenuId(null);
                                  props.onDuplicateRoute(route.id);
                                }}
                                onDuplicateTo={(targetId) => {
                                  setRouteMenuId(null);
                                  setDupTargetOpen(false);
                                  props.onDuplicateRoute(route.id, targetId);
                                }}
                                onToggleDupTarget={() =>
                                  setDupTargetOpen((v) => !v)
                                }
                                onCopyPath={() => {
                                  setRouteMenuId(null);
                                  props.onCopyRoutePath(route.id);
                                }}
                                onCopyCurl={() => {
                                  setRouteMenuId(null);
                                  props.onCopyRouteCurl(route.id);
                                }}
                                onToggle={() => {
                                  setRouteMenuId(null);
                                  props.onToggleRoute(route.id);
                                }}
                                onDelete={() => {
                                  setRouteMenuId(null);
                                  props.onDeleteRoute(route.id);
                                }}
                              />
                            ))
                          )}
                        </div>
                      ) : null}
                    </div>

                    {PROTOCOL_KINDS.filter((kind) => {
                      const cfg =
                        kind.id === 'graphql'
                          ? p.graphql
                          : kind.id === 'soap'
                            ? p.soap
                            : p.grpc;
                      return cfg.enabled;
                    }).map((kind) => {
                      const items =
                        kind.id === 'graphql'
                          ? p.graphql.operations.map((op) => ({
                              id: op.id,
                              chip: (op.operationType ?? 'query')
                                .slice(0, 1)
                                .toUpperCase(),
                              title: op.operationName || '(anonymous)',
                              meta: op.operationType ?? 'query'
                            }))
                          : kind.id === 'soap'
                            ? p.soap.operations.map((op) => ({
                                id: op.id,
                                chip: 'OP',
                                title: op.name,
                                meta: op.soapAction || 'SOAP'
                              }))
                            : p.grpc.methods.map((m) => ({
                                id: m.id,
                                chip: 'RPC',
                                title: m.method,
                                meta: m.service
                              }));
                      const endpointMeta =
                        kind.id === 'graphql'
                          ? p.graphql.path
                          : kind.id === 'soap'
                            ? p.soap.path
                            : `:${p.grpc.port ?? 'auto'}`;

                      return (
                        <div key={kind.id} className="env-tree-branch">
                          <div className="folder-title-row">
                            <button
                              type="button"
                              className={`folder-title-btn ${
                                isSelected &&
                                selectedProtocol === kind.id &&
                                !selectedProtocolItemId
                                  ? 'active'
                                  : ''
                              }`}
                              onClick={() =>
                                selectProtocol(env.id, kind.id, null)
                              }
                            >
                              <span className={`method-chip ${kind.id}`}>
                                {kind.chip}
                              </span>
                              <span>
                                {kind.label}
                                <span className="folder-title-meta">
                                  {' '}
                                  {endpointMeta}
                                </span>
                              </span>
                            </button>
                            {canEditHere ? (
                              <button
                                type="button"
                                className="btn ghost sm"
                                title={kind.addLabel}
                                onClick={() => props.onAddProtocol(kind.id)}
                              >
                                +
                              </button>
                            ) : null}
                          </div>
                          {items.length === 0 ? (
                            <div className="folder-empty">
                              No{' '}
                              {kind.id === 'grpc' ? 'methods' : 'operations'}
                            </div>
                          ) : (
                            items.map((item) => (
                              <button
                                key={item.id}
                                type="button"
                                className={`list-item list-item-nested ${
                                  isSelected &&
                                  selectedProtocol === kind.id &&
                                  selectedProtocolItemId === item.id
                                    ? 'active'
                                    : ''
                                }`}
                                onClick={() =>
                                  selectProtocol(env.id, kind.id, item.id)
                                }
                              >
                                <div className="title">
                                  <span className={`method-chip ${kind.id}`}>
                                    {item.chip}
                                  </span>
                                  <span className="title-path">{item.title}</span>
                                </div>
                                <div className="meta">{item.meta}</div>
                              </button>
                            ))
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
      {treeMenu ? (
        <ContextMenu
          label={treeMenu.folderId ? 'Folder actions' : 'Environment actions'}
          x={treeMenu.x}
          y={treeMenu.y}
          items={treeMenuItems()}
          onClose={closeTreeMenu}
        />
      ) : null}
    </aside>
  );
}

function RouteRow(props: {
  route: RouteDefinition;
  active: boolean;
  menuOpen: boolean;
  menuRef?: React.RefObject<HTMLDivElement | null>;
  otherEnvs: EnvironmentDefinition[];
  dupTargetOpen: boolean;
  onSelect: () => void;
  onOpenMenu: (e: ReactMouseEvent) => void;
  onDuplicate: () => void;
  onDuplicateTo: (envId: string) => void;
  onToggleDupTarget: () => void;
  onCopyPath: () => void;
  onCopyCurl: () => void;
  onToggle: () => void;
  onDelete: () => void;
  /** U3: view-only: no duplicate, enable/disable or delete */
  readOnly?: boolean;
}) {
  const disabled = props.route.enabled === false;
  const edit = !props.readOnly;
  return (
    <div
      className={`route-row${props.active ? ' is-active' : ''}${
        disabled ? ' is-disabled' : ''
      }`}
    >
      <button
        type="button"
        className={`list-item list-item-nested${props.active ? ' active' : ''}`}
        onClick={props.onSelect}
      >
        <RouteTitle route={props.route} />
      </button>
      <div className="route-row-actions" ref={props.menuRef}>
        <button
          type="button"
          className="btn icon-btn route-kebab"
          aria-label="Route actions"
          aria-expanded={props.menuOpen}
          onClick={props.onOpenMenu}
        >
          ⋯
        </button>
        {props.menuOpen ? (
          <KebabPanel anchorRef={props.menuRef} measureKey={props.dupTargetOpen}>
            {edit ? (
            <button
              type="button"
              className="chrome-menu-item"
              role="menuitem"
              onClick={props.onDuplicate}
            >
              Duplicate
            </button>
            ) : null}
            {!edit ? null : props.otherEnvs.length > 0 ? (
              <>
                <button
                  type="button"
                  className="chrome-menu-item"
                  role="menuitem"
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onToggleDupTarget();
                  }}
                >
                  Duplicate to environment…
                </button>
                {props.dupTargetOpen
                  ? props.otherEnvs.map((env) => (
                      <button
                        key={env.id}
                        type="button"
                        className="chrome-menu-item chrome-menu-item-nested"
                        role="menuitem"
                        onClick={() => props.onDuplicateTo(env.id)}
                      >
                        {env.name}
                      </button>
                    ))
                  : null}
              </>
            ) : (
              <button
                type="button"
                className="chrome-menu-item"
                role="menuitem"
                disabled
              >
                Duplicate to environment
              </button>
            )}
            <button
              type="button"
              className="chrome-menu-item"
              role="menuitem"
              onClick={props.onCopyPath}
            >
              Copy path
            </button>
            <button
              type="button"
              className="chrome-menu-item"
              role="menuitem"
              onClick={props.onCopyCurl}
            >
              Copy curl
            </button>
            {edit ? (
              <>
                <button
                  type="button"
                  className="chrome-menu-item"
                  role="menuitem"
                  onClick={props.onToggle}
                >
                  {disabled ? 'Enable' : 'Disable'}
                </button>
                <button
                  type="button"
                  className="chrome-menu-item danger"
                  role="menuitem"
                  onClick={props.onDelete}
                >
                  Delete
                </button>
              </>
            ) : null}
          </KebabPanel>
        ) : null}
      </div>
    </div>
  );
}

/** Issue 4: the route ⋯ menu floats above the tree instead of being clipped by it. */
function KebabPanel(props: { anchorRef?: React.RefObject<HTMLDivElement | null>; measureKey?: unknown; children: React.ReactNode }) {
  const fallback = useRef<HTMLDivElement | null>(null);
  return (
    <FloatingPanel anchorRef={props.anchorRef ?? fallback} className="route-kebab-panel" role="menu" measureKey={props.measureKey}>
      {props.children}
    </FloatingPanel>
  );
}

export const EnvSidebar = memo(EnvSidebarImpl);
