import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  Info,
  LogOut,
  Menu,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Sun,
  SunMoon,
  X,
} from "lucide-react";
import { Avatar, cx, StatusDot, type Tone } from "./primitives.js";

export type ShellIcon = ComponentType<{
  size?: number | string;
  className?: string;
  "aria-hidden"?: boolean | "true" | "false";
  strokeWidth?: number | string;
}>;

/** KasiTek Labs mark: layered squares, matching the console favicon and logo.png. */
export function KasiTekMark({ size = 24 }: { size?: number }) {
  const gradientId = `kasitek-mark-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg width={size} height={size} viewBox="41 47 364 364" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={gradientId} x1="0%" y1="100%" x2="0%" y2="0%">
          <stop offset="0%" stopColor="#0E1C2F" />
          <stop offset="100%" stopColor="#2A5080" />
        </linearGradient>
      </defs>
      <rect x="41" y="47" width="364" height="364" rx="72" fill="#FFFFFF" />
      <rect x="161" y="167" width="234" height="234" rx="14" fill="#0E1C2F" opacity="0.10" />
      <rect x="106" y="112" width="234" height="234" rx="14" fill="#0E1C2F" opacity="0.28" />
      <rect x="51" y="57" width="234" height="234" rx="14" fill={`url(#${gradientId})`} />
      <rect x="51" y="57" width="46" height="46" rx="8" fill="#C9A84C" />
    </svg>
  );
}

export interface ShellNavItem {
  id: string;
  label: string;
  icon: ShellIcon;
  active?: boolean;
  count?: number;
  title?: string;
  onSelect: () => void;
}

export interface ShellNavGroup {
  id?: string;
  label: string;
  items: ShellNavItem[];
  /** Force collapsible behaviour; defaults to auto (groups with 3+ items). */
  collapsible?: boolean;
}

export interface ShellServerOption {
  id: string;
  label: string;
  description?: string;
  tone?: Tone;
  icon?: ReactNode;
  active?: boolean;
  onSelect: () => void;
}

export interface ShellServerContext {
  icon?: ReactNode;
  label: string;
  meta?: string;
  tone?: Tone;
  optionsLabel?: string;
  options?: ShellServerOption[];
  /** Extra popover content rendered under the server options. */
  children?: ReactNode;
}

export interface ShellAccount {
  name: string;
  detail?: string;
  title?: string;
  onSelect?: () => void;
}

export interface ShellToast {
  message: string;
  tone?: "success" | "info" | "danger";
}

export interface AppShellProps {
  brand: { name: string; product: string; mark?: ReactNode; onSelect?: () => void };
  navGroups: ShellNavGroup[];
  server: ShellServerContext;
  account: ShellAccount;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  onRefresh?: () => void;
  refreshBusy?: boolean;
  onSearch?: () => void;
  searchLabel?: string;
  searchShortcut?: string;
  onSignOut?: () => void;
  headerActions?: ReactNode;
  overlay?: ReactNode;
  toast?: ShellToast | null;
  onDismissToast?: () => void;
  navLabel?: string;
  children: ReactNode;
}

const SIDEBAR_STORAGE_KEY = "kasitek:shell-collapsed";

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function AppShell({
  brand,
  navGroups,
  server,
  account,
  theme,
  onToggleTheme,
  onSearch,
  searchLabel = "Search",
  searchShortcut = "⌘K",
  onSignOut,
  headerActions,
  overlay,
  toast,
  onDismissToast,
  navLabel = "Primary navigation",
  children,
}: AppShellProps) {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [closedGroups, setClosedGroups] = useState<Record<string, boolean>>({});
  const sidebarId = useId();
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? "1" : "0");
    } catch {
      // Storage may be unavailable in private contexts.
    }
  }, [collapsed]);

  useEffect(() => {
    if (!mobileOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMobileOpen(false);
        menuButtonRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileOpen]);

  useEffect(() => {
    if (!onSearch) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setMobileOpen(false);
        onSearch();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onSearch]);

  return (
    <div className={cx("app-frame", collapsed && "is-collapsed", mobileOpen && "is-mobile-open")}>
      {mobileOpen ? (
        <div className="shell-backdrop" role="presentation" onClick={() => setMobileOpen(false)} />
      ) : null}

      <aside id={sidebarId} className={cx("shell-sidebar", mobileOpen && "is-open")} aria-label={navLabel}>
        <div className="shell-brand-row">
          {brand.onSelect ? (
            <button type="button" className="shell-brand" onClick={brand.onSelect} title={[brand.name, brand.product].filter(Boolean).join(" · ")}>
              <span className="brand-mark" aria-hidden="true">
                {brand.mark ?? <KasiTekMark />}
              </span>
              <span className="shell-brand-copy">
                <span className="shell-brand-name">{brand.name}</span>
              </span>
            </button>
          ) : (
            <div className="shell-brand">
              <span className="brand-mark" aria-hidden="true">
                {brand.mark ?? <KasiTekMark />}
              </span>
              <span className="shell-brand-copy">
                <span className="shell-brand-name">{brand.name}</span>
              </span>
            </div>
          )}
          <button
            type="button"
            className="icon-btn shell-collapse-btn"
            onClick={() => setCollapsed((current) => !current)}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed}
            aria-controls={sidebarId}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
        </div>

        {onSearch ? (
          <button
            type="button"
            className="shell-search"
            onClick={() => {
              setMobileOpen(false);
              onSearch();
            }}
            aria-label={searchLabel}
            title={searchLabel}
          >
            <Search size={14} aria-hidden="true" />
            <span className="shell-search-label">{searchLabel}</span>
            <kbd>{searchShortcut}</kbd>
          </button>
        ) : null}

        <nav className="shell-nav" aria-label="Sections">
          {navGroups.map((group, groupIndex) => {
            const groupKey = group.id ?? `${group.label}-${groupIndex}`;
            const collapsible = group.collapsible ?? group.items.length >= 3;
            const groupClosed = Boolean(closedGroups[groupKey]);
            const showItems = !collapsible || !groupClosed || collapsed;
            return (
              <div key={groupKey} className="shell-nav-group">
                {group.label ? (
                  collapsible ? (
                    <button
                      type="button"
                      className="shell-nav-label shell-nav-toggle"
                      aria-expanded={!groupClosed}
                      onClick={() =>
                        setClosedGroups((current) => ({ ...current, [groupKey]: !current[groupKey] }))
                      }
                    >
                      <span>{group.label}</span>
                      <ChevronDown size={12} className="shell-nav-chevron" aria-hidden="true" />
                    </button>
                  ) : (
                    <span className="shell-nav-label">{group.label}</span>
                  )
                ) : null}
                {showItems ? (
                  <div className="shell-nav-items">
                    {group.items.map((item) => {
                      const Icon = item.icon;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={cx("shell-nav-item", item.active && "is-active")}
                          aria-current={item.active ? "page" : undefined}
                          title={collapsed ? item.label : (item.title ?? undefined)}
                          onClick={() => {
                            setMobileOpen(false);
                            item.onSelect();
                          }}
                        >
                          <Icon size={15} aria-hidden="true" />
                          <span className="shell-nav-text">{item.label}</span>
                          {typeof item.count === "number" && item.count > 0 ? (
                            <span className="shell-nav-count" aria-label={`${item.count} pending`}>
                              {item.count}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })}
        </nav>

        <div className="shell-sidebar-foot">
          <button
            type="button"
            className="shell-theme-row"
            onClick={onToggleTheme}
            title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          >
            <SunMoon size={15} aria-hidden="true" />
            <span className="shell-theme-label">Switch theme</span>
          </button>
          <div className="shell-account">
            <button
              type="button"
              className="shell-account-btn"
              onClick={account.onSelect}
              title={account.title ?? account.name}
              disabled={!account.onSelect}
            >
              <Avatar name={account.name} size="sm" />
              <span className="shell-account-copy">
                <span className="shell-account-name">{account.name}</span>
                {account.detail ? <span className="shell-account-detail">{account.detail}</span> : null}
              </span>
            </button>
            {onSignOut ? (
              <button
                type="button"
                className="icon-btn shell-signout"
                onClick={onSignOut}
                aria-label="Sign out"
                title="Sign out"
              >
                <LogOut size={15} />
              </button>
            ) : null}
          </div>
        </div>
      </aside>

      <div className="shell-canvas">
        <header className="shell-toolbar">
          <button
            ref={menuButtonRef}
            type="button"
            className="icon-btn shell-menu-btn"
            onClick={() => {
              if (window.innerWidth <= 940) setMobileOpen(true);
              else setCollapsed(false);
            }}
            aria-label="Open navigation"
            aria-expanded={mobileOpen}
            aria-controls={sidebarId}
          >
            <Menu size={18} />
          </button>
          <ServerSwitcher server={server} />
          <div className="shell-toolbar-spacer" />
          <div className="shell-toolbar-actions">
            {onSearch ? (
              <button
                type="button"
                className="icon-btn shell-only-mobile"
                onClick={onSearch}
                aria-label={searchLabel}
                title={searchLabel}
              >
                <Search size={16} />
              </button>
            ) : null}
            {headerActions}
            <button
              type="button"
              className="icon-btn"
              onClick={onToggleTheme}
              aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
              title={theme === "dark" ? "Light theme" : "Dark theme"}
            >
              {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
            </button>
          </div>
        </header>
        <main className="shell-content">{children}</main>
      </div>

      {overlay}

      {toast ? (
        <div className="toast-region" role="status" aria-live="polite">
          <div className={cx("toast", toast.tone === "danger" ? "toast-danger" : toast.tone === "info" ? "toast-info" : "toast-success")}>
            {toast.tone === "danger" ? (
              <AlertTriangle size={15} aria-hidden="true" />
            ) : toast.tone === "info" ? (
              <Info size={15} aria-hidden="true" />
            ) : (
              <CheckCircle2 size={15} aria-hidden="true" />
            )}
            <span>{toast.message}</span>
            {onDismissToast ? (
              <button type="button" onClick={onDismissToast} aria-label="Dismiss notification">
                <X size={14} />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ServerSwitcher({ server }: { server: ShellServerContext }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const interactive = Boolean(server.options?.length || server.children);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const face = (
    <>
      <span className="shell-server-icon" aria-hidden="true">
        {server.icon ?? <span className="shell-server-glyph">K</span>}
      </span>
      <span className="shell-server-label">{server.label}</span>
      {server.meta ? <span className="shell-server-meta">{server.meta}</span> : null}
      {server.tone ? <StatusDot tone={server.tone} /> : null}
      {interactive ? <ChevronDown size={14} className="shell-server-chevron" aria-hidden="true" /> : null}
    </>
  );

  if (!interactive) {
    return <div className="shell-server is-static">{face}</div>;
  }

  return (
    <div className="shell-server-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={cx("shell-server", open && "is-open")}
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((current) => !current)}
      >
        {face}
      </button>
      {open ? (
        <div id={panelId} className="shell-popover" role="dialog" aria-label="Workspace context">
          {server.options?.length ? (
            <div className="shell-popover-section">
              {server.optionsLabel ? <div className="shell-popover-label">{server.optionsLabel}</div> : null}
              <div className="shell-popover-list">
                {server.options.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    className={cx("shell-popover-item", option.active && "is-active")}
                    onClick={() => {
                      setOpen(false);
                      option.onSelect();
                    }}
                  >
                    <span className="shell-popover-item-icon" aria-hidden="true">
                      {option.icon}
                    </span>
                    <span className="shell-popover-item-copy">
                      <span className="shell-popover-item-title">
                        {option.label}
                        {option.tone ? <StatusDot tone={option.tone} /> : null}
                      </span>
                      {option.description ? (
                        <span className="shell-popover-item-desc">{option.description}</span>
                      ) : null}
                    </span>
                    {option.active ? <Check size={14} className="shell-popover-check" aria-hidden="true" /> : null}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {server.children ? <div className="shell-popover-section shell-popover-custom">{server.children}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

export interface ShellCommandEntry {
  id: string;
  label: string;
  hint?: string;
  kind: string;
  icon: ShellIcon;
  onSelect: () => void;
}

export function CommandPalette({
  entries,
  onClose,
  placeholder = "Jump to a page or resource…",
}: {
  entries: ShellCommandEntry[];
  onClose: () => void;
  placeholder?: string;
}) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries.slice(0, 14);
    return entries
      .filter(
        (entry) =>
          entry.label.toLowerCase().includes(q) ||
          (entry.hint ?? "").toLowerCase().includes(q) ||
          entry.kind.toLowerCase().includes(q),
      )
      .slice(0, 18);
  }, [entries, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const activeIndex = filtered.length === 0 ? -1 : Math.min(selectedIndex, filtered.length - 1);

  return (
    <div className="command-layer" role="presentation" onMouseDown={onClose}>
      <div
        className="command-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="command-input-wrap">
          <Search size={15} aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={placeholder}
            aria-label="Search commands"
            aria-controls={listId}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setSelectedIndex((current) => Math.min(current + 1, Math.max(filtered.length - 1, 0)));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setSelectedIndex((current) => Math.max(current - 1, 0));
              } else if (event.key === "Enter" && activeIndex >= 0) {
                event.preventDefault();
                const entry = filtered[activeIndex];
                if (entry) {
                  onClose();
                  entry.onSelect();
                }
              }
            }}
          />
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close command palette">
            <X size={15} />
          </button>
        </div>
        <div className="command-results" id={listId} role="listbox" aria-label="Results">
          {filtered.length === 0 ? (
            <div className="command-empty">
              <p>No matches for “{query}”.</p>
            </div>
          ) : (
            filtered.map((entry, index) => {
              const Icon = entry.icon;
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  className={cx("command-item", index === activeIndex && "selected")}
                  onMouseEnter={() => setSelectedIndex(index)}
                  onClick={() => {
                    onClose();
                    entry.onSelect();
                  }}
                >
                  <Icon size={15} aria-hidden="true" />
                  <span className="command-item-label">{entry.label}</span>
                  {entry.hint ? <span className="cmd-kind">{entry.hint}</span> : null}
                </button>
              );
            })
          )}
        </div>
        <div className="command-foot">
          <span className="row" style={{ gap: 5 }}>
            <ChevronRight size={12} /> {filtered.length} result{filtered.length === 1 ? "" : "s"}
          </span>
          <span className="row" style={{ gap: 5 }}>
            <CornerDownLeft size={12} /> Open · Esc to close
          </span>
        </div>
      </div>
    </div>
  );
}

/** Small labelled row used in popover custom bodies (fixture controls, server details). */
export function ShellOptionRow({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="shell-option-row">
      <span className="shell-option-label">{label}</span>
      <div className="shell-option-control">{children}</div>
    </div>
  );
}

export function ShellSegmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
  ariaLabel: string;
}) {
  return (
    <div className="segmented shell-segmented" role="group" aria-label={ariaLabel}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={cx(value === option.value && "active")}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** Shared icon button used by app-specific toolbar actions. */
export function ToolbarButton({
  icon,
  label,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: ReactNode; label: string }) {
  return (
    <button type="button" className="shell-toolbar-button" aria-label={label} title={label} {...rest}>
      {icon}
      {children ? <span>{children}</span> : null}
    </button>
  );
}
