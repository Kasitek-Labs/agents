import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  History,
  KeyRound,
  Layers,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
} from "lucide-react";
import { ApiError, apiV1, errorMessage } from "../api.js";
import { useAgentsUi } from "../context.js";
import { Badge, Button, EmptyState, Field, Modal, cx } from "../primitives.js";
import { MemoryExplorer } from "./MemoryExplorer";

export type MemoryTab = "records" | "stores" | "categories" | "bindings";

const MEMORY_TABS: Array<{ id: MemoryTab; label: string }> = [
  { id: "records", label: "Explorer" },
  { id: "stores", label: "Stores" },
  { id: "categories", label: "Categories" },
  { id: "bindings", label: "Bindings" },
];

const MEMORY_MODES = ["exact", "lexical", "semantic", "hybrid"] as const;
type MemoryMode = (typeof MEMORY_MODES)[number];
const STORE_KINDS = ["in-memory", "sqlite", "postgres", "pgvector"] as const;
type StoreKind = (typeof STORE_KINDS)[number];

interface StoreView {
  id: string;
  name: string;
  kind: StoreKind;
  modes: MemoryMode[];
  durability?: string;
  secretRef?: string | null;
  status?: string;
  embedding?: Record<string, unknown> | null;
  createdAt?: string;
}

interface HealthBlocker {
  code?: string;
  message?: string;
  remedy?: string;
  path?: string;
}

interface StoreHealthView {
  status?: string;
  indexReady?: boolean;
  checks?: Array<{ name?: string; status?: string; code?: string }>;
  blockers?: HealthBlocker[];
  secretReference?: { configured?: boolean; available?: boolean; resolverStatus?: string };
  embedding?: Record<string, unknown>;
}

interface CategoryView {
  id?: string;
  categoryId: string;
  version: number;
  schema?: Record<string, unknown>;
  subjects?: string[];
  keys?: Record<string, unknown>;
  retentionDays?: number;
  recall?: { maxEntries?: number; maxTokens?: number };
  searchableFields?: Record<string, unknown>;
  digest?: string;
  status?: string;
  createdAt?: string;
}

interface BindingView {
  id: string;
  name: string;
  storeId: string;
  categories?: Array<{ categoryId: string; version: number }>;
  allowedModes?: MemoryMode[];
  defaultMode?: MemoryMode;
  outage?: "fail" | "omit";
  required?: boolean;
  allowRemoteQueryText?: boolean;
  limits?: Record<string, unknown>;
  status?: string;
  revision?: number;
}

interface BindingPreviewView {
  ready?: boolean;
  blockers?: HealthBlocker[];
  warnings?: HealthBlocker[];
  store?: StoreHealthView & { id?: string; name?: string; kind?: string; modes?: string[] };
  categories?: Array<{ categoryId: string; version: number; digest?: string; subjects?: string[] }>;
  effective?: {
    modes?: MemoryMode[];
    defaultMode?: MemoryMode;
    outage?: string;
    required?: boolean;
    limits?: Record<string, unknown>;
    remoteQueryTextAllowed?: boolean;
  };
}

const FIXTURE_STORES: StoreView[] = [
  {
    id: "store_dispatch_pg",
    name: "Dispatch PostgreSQL",
    kind: "postgres",
    modes: ["exact", "lexical"],
    durability: "database",
    secretRef: "sec_dispatch_memory_db",
    status: "active",
  },
  {
    id: "store_local_memory",
    name: "Local in-memory test store",
    kind: "in-memory",
    modes: ["exact", "lexical"],
    durability: "none",
    secretRef: null,
    status: "active",
  },
];

const FIXTURE_CATEGORIES: CategoryView[] = [
  {
    id: "cat_appointment_v2",
    categoryId: "appointment-preferences",
    version: 2,
    subjects: ["customer"],
    retentionDays: 90,
    recall: { maxEntries: 4, maxTokens: 200 },
    digest: "2b7f5b7e6fd1c0d1a3c38b74e52f011f7e73c2f4a10be5a3f4c8f7a4a1b2c3d4",
    status: "published",
    createdAt: "2026-12-16T11:20:00.000Z",
  },
  {
    id: "cat_comm_v1",
    categoryId: "communication-preferences",
    version: 1,
    subjects: ["customer"],
    retentionDays: 120,
    recall: { maxEntries: 2, maxTokens: 120 },
    digest: "8c6e9f0e4e1b2d3a5b7c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c",
    status: "published",
    createdAt: "2026-12-15T09:10:00.000Z",
  },
];

const FIXTURE_BINDINGS: BindingView[] = [
  {
    id: "membind_dispatch",
    name: "Dispatch memory",
    storeId: "store_dispatch_pg",
    categories: [{ categoryId: "appointment-preferences", version: 2 }],
    allowedModes: ["exact", "lexical"],
    defaultMode: "lexical",
    outage: "fail",
    required: true,
    allowRemoteQueryText: false,
    limits: { maxEntries: 4, maxTokens: 200 },
    status: "active",
    revision: 1,
  },
];

const DEFAULT_SCHEMA = JSON.stringify(
  {
    id: "slot-v1",
    type: "object",
    fields: {
      weekday: { type: "enum", values: ["monday", "tuesday", "wednesday", "thursday", "friday"] },
      period: { type: "enum", values: ["morning", "afternoon", "evening"] },
      timeZone: { type: "timeZone" },
    },
  },
  null,
  2,
);
const DEFAULT_KEYS = JSON.stringify(
  { "preferred-slot": { schema: "slot-v1", cardinality: "single" } },
  null,
  2,
);
const DEFAULT_SEARCHABLE = JSON.stringify(
  { "preferred-slot": ["weekday", "period", "timeZone"] },
  null,
  2,
);

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function arrayOf<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function textOf(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function numberOf(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeStore(raw: Record<string, unknown>): StoreView {
  return {
    id: textOf(raw.id),
    name: textOf(raw.name, "Memory store"),
    kind: (STORE_KINDS.includes(raw.kind as StoreKind) ? raw.kind : "in-memory") as StoreKind,
    modes: arrayOf<string>(raw.modes).filter((mode): mode is MemoryMode =>
      (MEMORY_MODES as readonly string[]).includes(mode),
    ),
    durability: textOf(raw.durability),
    secretRef: typeof raw.secretRef === "string" ? raw.secretRef : null,
    status: textOf(raw.status, "active"),
    embedding: objectOf(raw.embedding),
    createdAt: textOf(raw.createdAt),
  };
}

function normalizeCategory(raw: Record<string, unknown>): CategoryView {
  const recall = objectOf(raw.recall);
  return {
    id: textOf(raw.id),
    categoryId: textOf(raw.categoryId),
    version: numberOf(raw.version, 1),
    schema: objectOf(raw.schema),
    subjects: arrayOf<string>(raw.subjects),
    keys: objectOf(raw.keys),
    retentionDays: numberOf(raw.retentionDays, 0),
    recall: {
      maxEntries: numberOf(recall.maxEntries, 0),
      maxTokens: numberOf(recall.maxTokens, 0),
    },
    searchableFields: objectOf(raw.searchableFields),
    digest: textOf(raw.digest),
    status: textOf(raw.status, "published"),
    createdAt: textOf(raw.createdAt),
  };
}

function normalizeBinding(raw: Record<string, unknown>): BindingView {
  return {
    id: textOf(raw.id),
    name: textOf(raw.name, "Memory binding"),
    storeId: textOf(raw.storeId),
    categories: arrayOf<Record<string, unknown>>(raw.categories).map((entry) => ({
      categoryId: textOf(entry.categoryId),
      version: numberOf(entry.version, 1),
    })),
    allowedModes: arrayOf<string>(raw.allowedModes).filter((mode): mode is MemoryMode =>
      (MEMORY_MODES as readonly string[]).includes(mode),
    ),
    defaultMode: (MEMORY_MODES as readonly string[]).includes(textOf(raw.defaultMode))
      ? (raw.defaultMode as MemoryMode)
      : "lexical",
    outage: raw.outage === "omit" ? "omit" : "fail",
    required: raw.required !== false,
    allowRemoteQueryText: raw.allowRemoteQueryText === true,
    limits: objectOf(raw.limits),
    status: textOf(raw.status, "active"),
    revision: numberOf(raw.revision, 1),
  };
}

function categoryToken(categoryId: string, version: number): string {
  return `${categoryId}@v${version}`;
}

function parseJsonObject(label: string, value: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `${label} must be a JSON object.` };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: `${label} must be valid JSON.` };
  }
}

function statusTone(status: string | undefined): "success" | "warning" | "danger" | "neutral" {
  if (status === "ready" || status === "active" || status === "published" || status === "qualified") return "success";
  if (status === "misconfigured" || status === "disabled" || status === "archived") return "warning";
  if (status === "failed") return "danger";
  return "neutral";
}

function shortDigest(digest: string | undefined): string {
  if (!digest) return "—";
  return `${digest.slice(0, 12)}…`;
}

function formatTime(iso: string | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function BlockerList({ title, blocks }: { title: string; blocks: HealthBlocker[] }) {
  if (blocks.length === 0) return null;
  return (
    <div className="callout callout-danger" role="alert" style={{ marginTop: 10 }}>
      <AlertTriangle size={16} />
      <div>
        <strong>{title}</strong>
        <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
          {blocks.map((block, index) => (
            <li key={`${block.code ?? "blocker"}-${index}`} style={{ marginBottom: 5 }}>
              <span className="mono">{block.code ?? "BLOCKED"}</span>
              {block.message ? ` — ${block.message}` : ""}
              {block.remedy ? <div className="field-hint">Remedy: {block.remedy}</div> : null}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export function MemoryScreen({ tab }: { tab: MemoryTab }) {
  const {
    runtimeMode,
    fixtureMode,
    role,
    session,
    isAdmin,
    pushToast,
    navigate,
    allAgents,
  } = useAgentsUi();
  const [stores, setStores] = useState<StoreView[]>([]);
  const [categories, setCategories] = useState<CategoryView[]>([]);
  const [bindings, setBindings] = useState<BindingView[]>([]);
  const [versionsByCategory, setVersionsByCategory] = useState<Record<string, CategoryView[]>>({});
  const [healthByStore, setHealthByStore] = useState<Record<string, StoreHealthView>>({});
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [storeModalOpen, setStoreModalOpen] = useState(false);
  const [storeForm, setStoreForm] = useState({
    name: "",
    kind: "in-memory" as StoreKind,
    modes: ["exact", "lexical"] as MemoryMode[],
    secretRef: "",
  });
  const [storeFormError, setStoreFormError] = useState<string | null>(null);

  const [categoryModalOpen, setCategoryModalOpen] = useState(false);
  const [categoryForm, setCategoryForm] = useState({
    categoryId: "",
    version: "1",
    schema: DEFAULT_SCHEMA,
    subjects: "customer",
    keys: DEFAULT_KEYS,
    retentionDays: "90",
    maxEntries: "4",
    maxTokens: "200",
    searchableFields: DEFAULT_SEARCHABLE,
  });
  const [categoryFormError, setCategoryFormError] = useState<string | null>(null);

  const [bindingModalOpen, setBindingModalOpen] = useState(false);
  const [bindingForm, setBindingForm] = useState({
    name: "",
    storeId: "",
    categories: [] as string[],
    allowedModes: ["exact", "lexical"] as MemoryMode[],
    defaultMode: "lexical" as MemoryMode,
    outage: "fail" as "fail" | "omit",
    required: true,
    allowRemoteQueryText: false,
    maxEntries: "10",
    maxTokens: "512",
    minSimilarity: "",
  });
  const [bindingPreview, setBindingPreview] = useState<BindingPreviewView | null>(null);
  const [bindingPreviewError, setBindingPreviewError] = useState<string | null>(null);
  const [bindingFormError, setBindingFormError] = useState<string | null>(null);
  const [bindingPreviewKey, setBindingPreviewKey] = useState("");

  const grants = session?.grants ?? [];
  const hasGrant = (permission: string) =>
    grants.some((grant) => grant === "*" || grant === "memory:*" || grant === permission);
  const canManage =
    runtimeMode === "fixture"
      ? role !== "member"
      : Boolean(isAdmin || session?.role === "admin" || hasGrant("memory:manage"));
  const hasRecordAccess =
    runtimeMode === "fixture"
      ? role !== "member"
      : Boolean(isAdmin || session?.role === "admin" || hasGrant("memory:read") || hasGrant("memory:write") || hasGrant("memory:forget"));

  const loadFixtureData = useCallback(() => {
    if (fixtureMode === "empty") {
      setStores([]);
      setCategories([]);
      setBindings([]);
      setVersionsByCategory({});
      setHealthByStore({});
      return;
    }
    setStores(FIXTURE_STORES);
    setCategories(FIXTURE_CATEGORIES);
    setBindings(FIXTURE_BINDINGS);
    setVersionsByCategory(
      Object.fromEntries(FIXTURE_CATEGORIES.map((category) => [category.categoryId, [category]])),
    );
    setHealthByStore(
      Object.fromEntries(
        FIXTURE_STORES.map((store) => [
          store.id,
          {
            status: "ready",
            indexReady: true,
            checks: [{ name: "store", status: "ok" }],
            blockers: [],
            secretReference: { configured: Boolean(store.secretRef), available: true },
          },
        ]),
      ),
    );
  }, [fixtureMode]);

  const loadLiveData = useCallback(async () => {
    setLoading(true);
    setAccessError(null);
    setActionError(null);
    if (!canManage) {
      if (!hasRecordAccess) {
        setAccessError(
          "You need memory:read/record access, or memory:manage to view memory configuration. Contact a workspace owner if you should have access.",
        );
        setLoading(false);
        return;
      }
      setStores([]);
      setCategories([]);
      setBindings([]);
      setVersionsByCategory({});
      setHealthByStore({});
      setLoaded(true);
      setLoading(false);
      return;
    }
    try {
      const storePayload = await apiV1<{ stores?: Array<Record<string, unknown>> }>("GET", "/v1/memory/stores");
      const [categoryPayload, bindingPayload] = await Promise.all([
        apiV1<{ categories?: Array<Record<string, unknown>> }>("GET", "/v1/memory/categories"),
        apiV1<{ bindings?: Array<Record<string, unknown>> }>("GET", "/v1/memory/bindings"),
      ]);
      setStores((storePayload.stores ?? []).map(normalizeStore));
      setCategories((categoryPayload.categories ?? []).map(normalizeCategory));
      setBindings((bindingPayload.bindings ?? []).map(normalizeBinding));
      setLoaded(true);
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        setAccessError(
          "You need the memory:manage permission to view memory configuration. Contact a workspace owner if you should have access.",
        );
      } else {
        setAccessError(errorMessage(error));
      }
    } finally {
      setLoading(false);
    }
  }, [canManage, hasRecordAccess]);

  const load = useCallback(async () => {
    if (runtimeMode === "fixture") {
      setAccessError(null);
      setActionError(null);
      loadFixtureData();
      setLoading(false);
      setLoaded(true);
      return;
    }
    await loadLiveData();
  }, [loadFixtureData, loadLiveData, runtimeMode]);

  useEffect(() => {
    void load();
  }, [load]);

  const testStoreHealth = async (store: StoreView) => {
    if (busy) return;
    setBusy(`test:${store.id}`);
    setActionError(null);
    try {
      if (runtimeMode === "fixture") {
        setHealthByStore((current) => ({
          ...current,
          [store.id]: {
            status: "ready",
            indexReady: true,
            checks: [
              { name: "store adapter", status: "ok" },
              { name: "secret reference", status: store.secretRef ? "ok" : "not required" },
            ],
            blockers: [],
            secretReference: { configured: Boolean(store.secretRef), available: true },
          },
        }));
        pushToast(`Health test passed for “${store.name}”.`);
      } else {
        const response = await apiV1<{ health?: StoreHealthView }>(
          "POST",
          `/v1/memory/stores/${encodeURIComponent(store.id)}/test`,
          {},
        );
        const health = objectOf(response.health) as StoreHealthView;
        setHealthByStore((current) => ({ ...current, [store.id]: health }));
        pushToast(
          health.status === "ready"
            ? `Health test passed for “${store.name}”.`
            : `Health test found issues for “${store.name}”.`,
          health.status === "ready" ? "success" : "danger",
        );
      }
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const openStoreModal = () => {
    setStoreForm({ name: "", kind: "in-memory", modes: ["exact", "lexical"], secretRef: "" });
    setStoreFormError(null);
    setStoreModalOpen(true);
  };

  const submitStore = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const name = storeForm.name.trim();
    if (!name) {
      setStoreFormError("Enter a store name.");
      return;
    }
    if (storeForm.modes.length === 0) {
      setStoreFormError("Choose at least one retrieval mode.");
      return;
    }
    if (storeForm.kind !== "in-memory" && !storeForm.secretRef.trim()) {
      setStoreFormError("Add a logical secret reference ID so the server can resolve credentials. Never paste a credential value here.");
      return;
    }
    if (storeForm.kind !== "pgvector" && storeForm.modes.some((mode) => mode === "semantic" || mode === "hybrid")) {
      setStoreFormError("Semantic and hybrid modes require a pgvector store.");
      return;
    }
    setBusy("store-create");
    setStoreFormError(null);
    try {
      if (runtimeMode === "fixture") {
        const created: StoreView = {
          id: `store_${Date.now()}`,
          name,
          kind: storeForm.kind,
          modes: [...storeForm.modes],
          durability: storeForm.kind === "in-memory" ? "none" : storeForm.kind === "sqlite" ? "file" : "database",
          secretRef: storeForm.secretRef.trim() || null,
          status: "active",
        };
        setStores((current) => [created, ...current]);
        pushToast(`Memory store “${name}” registered.`);
      } else {
        const payload = {
          name,
          kind: storeForm.kind,
          modes: storeForm.modes,
          ...(storeForm.secretRef.trim() ? { secretRef: storeForm.secretRef.trim() } : {}),
        };
        const response = await apiV1<{ store?: Record<string, unknown> }>("POST", "/v1/memory/stores", payload);
        const created = normalizeStore(objectOf(response.store));
        setStores((current) => [created, ...current.filter((item) => item.id !== created.id)]);
        pushToast(`Memory store “${name}” registered.`);
      }
      setStoreModalOpen(false);
    } catch (error) {
      setStoreFormError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const openCategoryModal = () => {
    setCategoryForm({
      categoryId: "",
      version: "1",
      schema: DEFAULT_SCHEMA,
      subjects: "customer",
      keys: DEFAULT_KEYS,
      retentionDays: "90",
      maxEntries: "4",
      maxTokens: "200",
      searchableFields: DEFAULT_SEARCHABLE,
    });
    setCategoryFormError(null);
    setCategoryModalOpen(true);
  };

  const submitCategory = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const categoryId = categoryForm.categoryId.trim();
    const version = Number(categoryForm.version);
    if (!categoryId) {
      setCategoryFormError("Enter a category ID.");
      return;
    }
    if (!Number.isSafeInteger(version) || version < 1) {
      setCategoryFormError("Version must be a positive integer. Published versions are immutable.");
      return;
    }
    const subjects = categoryForm.subjects
      .split(",")
      .map((subject) => subject.trim())
      .filter(Boolean);
    if (subjects.length === 0) {
      setCategoryFormError("Add at least one subject type.");
      return;
    }
    const schema = parseJsonObject("Schema", categoryForm.schema);
    if (!schema.ok) return setCategoryFormError(schema.error);
    const keys = parseJsonObject("Keys", categoryForm.keys);
    if (!keys.ok) return setCategoryFormError(keys.error);
    const searchableFields = parseJsonObject("Searchable fields", categoryForm.searchableFields);
    if (!searchableFields.ok) return setCategoryFormError(searchableFields.error);
    const retentionDays = Number(categoryForm.retentionDays);
    const maxEntries = Number(categoryForm.maxEntries);
    const maxTokens = Number(categoryForm.maxTokens);
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
      setCategoryFormError("Retention days must be a positive number.");
      return;
    }
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      setCategoryFormError("Recall max entries must be a positive integer.");
      return;
    }
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) {
      setCategoryFormError("Recall max tokens must be a non-negative integer.");
      return;
    }
    setBusy("category-create");
    setCategoryFormError(null);
    try {
      const payload = {
        categoryId,
        version,
        schema: schema.value,
        subjects,
        keys: keys.value,
        retentionDays,
        recall: { maxEntries, maxTokens },
        searchableFields: searchableFields.value,
      };
      if (runtimeMode === "fixture") {
        const created: CategoryView = {
          id: `cat_${categoryId}_${version}`,
          categoryId,
          version,
          schema: schema.value,
          subjects,
          keys: keys.value,
          retentionDays,
          recall: { maxEntries, maxTokens },
          searchableFields: searchableFields.value,
          digest: "fixture-category-digest",
          status: "published",
          createdAt: new Date().toISOString(),
        };
        setCategories((current) => [created, ...current.filter((item) => !(item.categoryId === categoryId && item.version === version))]);
        setVersionsByCategory((current) => {
          if (!(categoryId in current)) return current;
          const next = { ...current };
          delete next[categoryId];
          return next;
        });
        pushToast(`Published category “${categoryId}” v${version}.`);
      } else {
        const response = await apiV1<{ category?: Record<string, unknown> }>("POST", "/v1/memory/categories", payload);
        const created = normalizeCategory(objectOf(response.category));
        setCategories((current) => [created, ...current.filter((item) => item.categoryId !== created.categoryId)]);
        setVersionsByCategory((current) => {
          if (!(created.categoryId in current)) return current;
          const next = { ...current };
          delete next[created.categoryId];
          return next;
        });
        pushToast(`Published category “${categoryId}” v${version}.`);
      }
      setCategoryModalOpen(false);
    } catch (error) {
      setCategoryFormError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const showCategoryVersions = async (category: CategoryView) => {
    if (busy) return;
    if (versionsByCategory[category.categoryId]) {
      setVersionsByCategory((current) => {
        const next = { ...current };
        delete next[category.categoryId];
        return next;
      });
      return;
    }
    setBusy(`versions:${category.categoryId}`);
    setActionError(null);
    try {
      if (runtimeMode === "fixture") {
        const versions = FIXTURE_CATEGORIES.filter((item) => item.categoryId === category.categoryId);
        setVersionsByCategory((current) => ({
          ...current,
          [category.categoryId]: versions.length > 0 ? versions : [category],
        }));
      } else {
        const response = await apiV1<{ versions?: Array<Record<string, unknown>> }>(
          "GET",
          `/v1/memory/categories/${encodeURIComponent(category.categoryId)}/versions`,
        );
        setVersionsByCategory((current) => ({
          ...current,
          [category.categoryId]: (response.versions ?? []).map(normalizeCategory),
        }));
      }
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const openBindingModal = () => {
    const firstStore = stores[0];
    const availableModes = firstStore?.modes.length ? firstStore.modes : (["exact", "lexical"] as MemoryMode[]);
    setBindingForm({
      name: "",
      storeId: firstStore?.id ?? "",
      categories: [],
      allowedModes: availableModes.filter((mode) => mode === "exact" || mode === "lexical"),
      defaultMode: availableModes.includes("lexical") ? "lexical" : availableModes[0] ?? "lexical",
      outage: "fail",
      required: true,
      allowRemoteQueryText: false,
      maxEntries: "10",
      maxTokens: "512",
      minSimilarity: "",
    });
    setBindingPreview(null);
    setBindingPreviewError(null);
    setBindingFormError(null);
    setBindingPreviewKey("");
    setBindingModalOpen(true);
  };

  const bindingPayload = useMemo(() => {
    const maxEntries = Number(bindingForm.maxEntries);
    const maxTokens = Number(bindingForm.maxTokens);
    const limits: Record<string, unknown> = {};
    if (Number.isFinite(maxEntries) && maxEntries > 0) limits.maxEntries = Math.trunc(maxEntries);
    if (Number.isFinite(maxTokens) && maxTokens >= 0) limits.maxTokens = Math.trunc(maxTokens);
    if (bindingForm.minSimilarity.trim() && Number.isFinite(Number(bindingForm.minSimilarity))) {
      limits.minSimilarity = Number(bindingForm.minSimilarity);
    }
    return {
      name: bindingForm.name.trim(),
      storeId: bindingForm.storeId,
      categories: bindingForm.categories.map((token) => {
        const separator = token.lastIndexOf("@v");
        return {
          categoryId: token.slice(0, separator),
          version: Number(token.slice(separator + 2)),
        };
      }),
      allowedModes: bindingForm.allowedModes,
      defaultMode: bindingForm.defaultMode,
      outage: bindingForm.outage,
      required: bindingForm.required,
      allowRemoteQueryText: bindingForm.allowRemoteQueryText,
      ...(Object.keys(limits).length > 0 ? { limits } : {}),
    };
  }, [bindingForm]);

  const invalidatePreview = () => {
    setBindingPreview(null);
    setBindingPreviewError(null);
    setBindingPreviewKey("");
  };

  const previewBinding = async () => {
    if (busy) return;
    const localBlocker = (code: string, message: string, remedy: string) => {
      setBindingPreview({ ready: false, blockers: [{ code, message, remedy }], warnings: [] });
      setBindingPreviewError(null);
      setBindingPreviewKey("");
    };
    if (!bindingForm.name.trim()) {
      localBlocker("MEMORY_BINDING_NAME_REQUIRED", "A binding name is required.", "Enter a descriptive binding name.");
      return;
    }
    if (!bindingForm.storeId) {
      localBlocker(
        "MEMORY_STORE_NOT_FOUND",
        "Choose a memory store before previewing.",
        "Register a store or select an existing registered store.",
      );
      return;
    }
    if (bindingForm.categories.length === 0) {
      localBlocker(
        "MEMORY_CATEGORY_REQUIRED",
        "Choose at least one approved category version.",
        "Select a published category version under Approved category versions, or publish one first.",
      );
      return;
    }
    if (bindingForm.allowedModes.length === 0) {
      localBlocker(
        "MEMORY_MODE_REQUIRED",
        "Choose at least one allowed retrieval mode.",
        "Select a mode supported by the chosen store.",
      );
      return;
    }
    if (!bindingForm.allowedModes.includes(bindingForm.defaultMode)) {
      localBlocker(
        "MEMORY_DEFAULT_MODE_NOT_ALLOWED",
        "The default mode must also be one of the allowed modes.",
        "Select the default mode under allowed modes or choose another default mode.",
      );
      return;
    }
    setBusy("binding-preview");
    setBindingPreviewError(null);
    setBindingFormError(null);
    try {
      const key = JSON.stringify(bindingPayload);
      if (runtimeMode === "fixture") {
        const store = stores.find((item) => item.id === bindingForm.storeId);
        const unsupportedModes = bindingForm.allowedModes.filter((mode) => !(store?.modes ?? []).includes(mode));
        const invalidCategories = bindingPayload.categories.filter(
          (ref) => !categories.some((category) => category.categoryId === ref.categoryId && versionOfCategory(category) === ref.version),
        );
        const blockers: HealthBlocker[] = [];
        const previewLimits = bindingPayload.limits ?? {};
        if (!store) {
          blockers.push({ code: "MEMORY_STORE_NOT_FOUND", message: "The selected store is unavailable.", remedy: "Register or choose another store." });
        }
        if (unsupportedModes.length > 0) {
          blockers.push({
            code: "MEMORY_MODE_UNSUPPORTED",
            message: `Store does not support mode(s): ${unsupportedModes.join(", ")}.`,
            remedy: `Choose only registered store modes: ${(store?.modes ?? []).join(", ")}.`,
          });
        }
        if (invalidCategories.length > 0 && bindingForm.categories.length > 0) {
          blockers.push({
            code: "MEMORY_CATEGORY_VERSION_MISSING",
            message: "A selected category version is not published in this workspace.",
            remedy: "Publish the requested immutable category version or update the binding reference.",
          });
        }
        setBindingPreview({
          ready: blockers.length === 0,
          blockers,
          warnings: [],
          store: store
            ? { id: store.id, name: store.name, kind: store.kind, modes: store.modes, status: "ready", blockers: [] }
            : undefined,
          categories: bindingPayload.categories.map((ref) => ({
            categoryId: ref.categoryId,
            version: ref.version,
            subjects: ["customer"],
          })),
          effective: {
            modes: bindingForm.allowedModes,
            defaultMode: bindingForm.defaultMode,
            outage: bindingForm.outage,
            required: bindingForm.required,
            limits: previewLimits,
            remoteQueryTextAllowed: bindingForm.allowRemoteQueryText,
          },
        });
      } else {
        const response = await apiV1<{ preview?: BindingPreviewView }>(
          "POST",
          "/v1/memory/bindings/preview",
          bindingPayload,
        );
        setBindingPreview(objectOf(response.preview) as BindingPreviewView);
      }
      setBindingPreviewKey(key);
    } catch (error) {
      setBindingPreview(null);
      setBindingPreviewError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const publishBinding = async () => {
    if (busy) return;
    if (!bindingPreview?.ready) {
      setBindingFormError("Preview must pass before this binding can be published. Resolve the blockers and preview again.");
      return;
    }
    if (bindingPreviewKey !== JSON.stringify(bindingPayload)) {
      setBindingFormError("The form changed after preview. Preview again before publishing.");
      return;
    }
    setBusy("binding-create");
    setBindingFormError(null);
    try {
      if (runtimeMode === "fixture") {
        const created: BindingView = {
          id: `membind_${Date.now()}`,
          name: bindingForm.name.trim(),
          storeId: bindingForm.storeId,
          categories: bindingPayload.categories,
          allowedModes: [...bindingForm.allowedModes],
          defaultMode: bindingForm.defaultMode,
          outage: bindingForm.outage,
          required: bindingForm.required,
          allowRemoteQueryText: bindingForm.allowRemoteQueryText,
          ...(bindingPayload.limits ? { limits: bindingPayload.limits } : {}),
          status: "active",
          revision: 1,
        };
        setBindings((current) => [created, ...current]);
        pushToast(`Binding “${created.name}” published.`);
      } else {
        const response = await apiV1<{ binding?: Record<string, unknown> }>("POST", "/v1/memory/bindings", bindingPayload);
        const created = normalizeBinding(objectOf(response.binding));
        setBindings((current) => [created, ...current.filter((item) => item.id !== created.id)]);
        pushToast(`Binding “${created.name}” published.`);
      }
      setBindingModalOpen(false);
    } catch (error) {
      setBindingFormError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const storeById = useMemo(() => new Map(stores.map((store) => [store.id, store])), [stores]);
  const agentsUsingBinding = useCallback(
    (bindingId: string) =>
      allAgents.filter((agent) => objectOf(agent.rawConfig).memoryBindingId === bindingId),
    [allAgents],
  );

  const selectedBindingStore = storeById.get(bindingForm.storeId);

  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Memory</h1>
          <p className="page-subtitle">
            Register stores by secret reference, publish immutable category versions and bind approved categories to
            agents. Credentials and record values are never shown in this screen.
          </p>
        </div>
        <div className="row wrap">
          {tab === "stores" && canManage ? (
            <Button variant="primary" onClick={openStoreModal}>
              <Plus size={15} /> Register store
            </Button>
          ) : null}
          {tab === "categories" && canManage ? (
            <Button variant="primary" onClick={openCategoryModal}>
              <Plus size={15} /> Publish category
            </Button>
          ) : null}
          {tab === "bindings" && canManage ? (
            <Button variant="primary" onClick={openBindingModal}>
              <Plus size={15} /> New binding
            </Button>
          ) : null}
          <Button variant="secondary" onClick={() => void load()} disabled={loading || busy !== null}>
            <RefreshCw size={15} /> Refresh
          </Button>
        </div>
      </div>

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Memory sections">
          {MEMORY_TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={cx(tab === item.id && "active")}
              aria-current={tab === item.id ? "page" : undefined}
              onClick={() => navigate(`/memory/${item.id}`)}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="stack" style={{ minWidth: 0 }}>
          {canManage && !hasRecordAccess ? (
            <div className="callout callout-info">
              <ShieldCheck size={16} />
              <div>
                <strong>Configuration only.</strong> Your role can manage stores, categories and bindings, but cannot
                read, correct or forget remembered records.
              </div>
            </div>
          ) : null}
          {actionError ? (
            <div className="callout callout-danger" role="alert">
              <AlertTriangle size={16} />
              <div>{actionError}</div>
            </div>
          ) : null}

          {loading ? (
            <div className="empty-state" role="status">
              <h3>Loading memory configuration…</h3>
              <p>Fetching stores, category versions and bindings.</p>
            </div>
          ) : accessError ? (
            <EmptyState
              icon={<ShieldCheck size={28} />}
              title="Memory configuration unavailable"
              description={accessError}
              action={
                <Button variant="secondary" onClick={() => void load()}>
                  Retry
                </Button>
              }
            />
          ) : !loaded ? null : tab === "records" ? (
            <MemoryExplorer
              stores={stores}
              canExplore={hasRecordAccess}
              runtimeMode={runtimeMode}
              tenantId={session?.tenantId ?? (runtimeMode === "fixture" ? "fixture" : "anonymous")}
            />
          ) : tab === "stores" ? (
            <StoresPanel
              stores={stores}
              healthByStore={healthByStore}
              busy={busy}
              canManage={canManage}
              onTest={(store) => void testStoreHealth(store)}
              onRegister={openStoreModal}
            />
          ) : tab === "categories" ? (
            <CategoriesPanel
              categories={categories}
              versionsByCategory={versionsByCategory}
              busy={busy}
              canManage={canManage}
              onShowVersions={(category) => void showCategoryVersions(category)}
              onPublish={openCategoryModal}
            />
          ) : (
            <BindingsPanel
              bindings={bindings}
              storeById={storeById}
              agentsUsingBinding={agentsUsingBinding}
              canManage={canManage}
              onNew={openBindingModal}
            />
          )}
        </div>
      </div>

      <Modal
        open={storeModalOpen}
        title="Register memory store"
        description="Store configuration contains a logical secretRef only. Resolve credentials server-side; never enter a password, API key or connection string here."
        onClose={() => setStoreModalOpen(false)}
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setStoreModalOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form="memory-store-form" disabled={busy === "store-create"}>
              {busy === "store-create" ? "Registering…" : "Register store"}
            </Button>
          </>
        }
      >
        <form id="memory-store-form" className="stack" onSubmit={(event) => void submitStore(event)}>
          {storeFormError ? (
            <div className="callout callout-danger" role="alert">
              <AlertTriangle size={16} />
              <div>{storeFormError}</div>
            </div>
          ) : null}
          <Field label="Store name">
            <input
              className="text-input"
              aria-label="Store name"
              value={storeForm.name}
              onChange={(event) => setStoreForm((current) => ({ ...current, name: event.target.value }))}
              placeholder="e.g. Dispatch PostgreSQL"
            />
          </Field>
          <Field label="Adapter" hint="SQLite, PostgreSQL and pgvector stores require a logical secret reference.">
            <select
              className="select-input"
              aria-label="Adapter"
              value={storeForm.kind}
              onChange={(event) => {
                const kind = event.target.value as StoreKind;
                setStoreForm((current) => ({
                  ...current,
                  kind,
                  modes:
                    kind === "pgvector"
                      ? current.modes
                      : current.modes.filter((mode) => mode === "exact" || mode === "lexical"),
                }));
              }}
            >
              {STORE_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {kind}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Secret reference" hint="Logical secret_refs id resolved by the server. Do not paste a raw credential.">
            <input
              className="text-input"
              aria-label="Secret reference"
              value={storeForm.secretRef}
              onChange={(event) => setStoreForm((current) => ({ ...current, secretRef: event.target.value }))}
              placeholder={storeForm.kind === "in-memory" ? "Not required for in-memory" : "sec_memory_db"}
              disabled={storeForm.kind === "in-memory"}
            />
          </Field>
          <div>
            <div className="field-label" style={{ marginBottom: 6 }}>Retrieval modes</div>
            <div className="row wrap">
              {MEMORY_MODES.map((mode) => {
                const disabled = (mode === "semantic" || mode === "hybrid") && storeForm.kind !== "pgvector";
                return (
                  <label key={mode} className="checkbox-row" style={{ opacity: disabled ? 0.55 : 1 }}>
                    <input
                      type="checkbox"
                      checked={storeForm.modes.includes(mode)}
                      disabled={disabled}
                      onChange={(event) =>
                        setStoreForm((current) => ({
                          ...current,
                          modes: event.target.checked
                            ? [...current.modes, mode]
                            : current.modes.filter((entry) => entry !== mode),
                        }))
                      }
                    />
                    <span className="mono">{mode}</span>
                  </label>
                );
              })}
            </div>
            {storeForm.kind !== "pgvector" ? (
              <div className="field-hint">Semantic and hybrid modes require a pgvector store.</div>
            ) : null}
          </div>
        </form>
      </Modal>

      <Modal
        open={categoryModalOpen}
        title="Publish memory category version"
        description="Published category versions are immutable. The schema, keys, retention, recall budgets and searchable fields become part of the version digest."
        onClose={() => setCategoryModalOpen(false)}
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setCategoryModalOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form="memory-category-form" disabled={busy === "category-create"}>
              {busy === "category-create" ? "Publishing…" : "Publish immutable version"}
            </Button>
          </>
        }
      >
        <form id="memory-category-form" className="stack" onSubmit={(event) => void submitCategory(event)}>
          {categoryFormError ? (
            <div className="callout callout-danger" role="alert">
              <AlertTriangle size={16} />
              <div>{categoryFormError}</div>
            </div>
          ) : null}
          <div className="section-grid" style={{ gridTemplateColumns: "1fr 1fr" }}>
            <Field label="Category ID">
              <input
                className="text-input"
                aria-label="Category ID"
                value={categoryForm.categoryId}
                onChange={(event) => setCategoryForm((current) => ({ ...current, categoryId: event.target.value }))}
                placeholder="appointment-preferences"
              />
            </Field>
            <Field label="Version" hint="Versions must be sequential and cannot be republished.">
              <input
                className="text-input"
                aria-label="Version"
                type="number"
                min={1}
                value={categoryForm.version}
                onChange={(event) => setCategoryForm((current) => ({ ...current, version: event.target.value }))}
              />
            </Field>
          </div>
          <Field label="Subjects" hint="Comma-separated subject types. Example: customer, team.">
            <input
              className="text-input"
              aria-label="Subjects"
              value={categoryForm.subjects}
              onChange={(event) => setCategoryForm((current) => ({ ...current, subjects: event.target.value }))}
            />
          </Field>
          <Field label="Schema (JSON)" hint="Object schema with id, type: object and typed fields.">
            <textarea
              className="textarea-input"
              aria-label="Schema JSON"
              style={{ fontFamily: "var(--font-mono)", fontSize: 12, minHeight: 150 }}
              value={categoryForm.schema}
              onChange={(event) => setCategoryForm((current) => ({ ...current, schema: event.target.value }))}
              spellCheck={false}
            />
          </Field>
          <Field label="Keys (JSON)" hint="Key definitions referencing the schema and single-cardinality semantics.">
            <textarea
              className="textarea-input"
              aria-label="Keys JSON"
              style={{ fontFamily: "var(--font-mono)", fontSize: 12, minHeight: 100 }}
              value={categoryForm.keys}
              onChange={(event) => setCategoryForm((current) => ({ ...current, keys: event.target.value }))}
              spellCheck={false}
            />
          </Field>
          <Field label="Searchable fields (JSON)" hint="Optional per-key field allowlist used for lexical recall.">
            <textarea
              className="textarea-input"
              aria-label="Searchable fields JSON"
              style={{ fontFamily: "var(--font-mono)", fontSize: 12, minHeight: 90 }}
              value={categoryForm.searchableFields}
              onChange={(event) => setCategoryForm((current) => ({ ...current, searchableFields: event.target.value }))}
              spellCheck={false}
            />
          </Field>
          <div className="section-grid" style={{ gridTemplateColumns: "repeat(3, 1fr)" }}>
            <Field label="Retention days">
              <input
                className="text-input"
                aria-label="Retention days"
                type="number"
                min={1}
                value={categoryForm.retentionDays}
                onChange={(event) => setCategoryForm((current) => ({ ...current, retentionDays: event.target.value }))}
              />
            </Field>
            <Field label="Recall max entries">
              <input
                className="text-input"
                aria-label="Recall max entries"
                type="number"
                min={1}
                value={categoryForm.maxEntries}
                onChange={(event) => setCategoryForm((current) => ({ ...current, maxEntries: event.target.value }))}
              />
            </Field>
            <Field label="Recall max tokens">
              <input
                className="text-input"
                aria-label="Recall max tokens"
                type="number"
                min={0}
                value={categoryForm.maxTokens}
                onChange={(event) => setCategoryForm((current) => ({ ...current, maxTokens: event.target.value }))}
              />
            </Field>
          </div>
        </form>
      </Modal>

      <Modal
        open={bindingModalOpen}
        title="Create memory binding"
        description="Preview validates the store, immutable category versions, modes and limits before publishing. A binding never exposes credentials or record values."
        onClose={() => setBindingModalOpen(false)}
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setBindingModalOpen(false)}>
              Cancel
            </Button>
            <Button variant="secondary" onClick={() => void previewBinding()} disabled={busy === "binding-preview" || busy === "binding-create"}>
              {busy === "binding-preview" ? "Previewing…" : "Preview binding"}
            </Button>
            <Button
              variant="primary"
              onClick={() => void publishBinding()}
              disabled={
                busy === "binding-create" ||
                !bindingPreview?.ready ||
                bindingPreviewKey !== JSON.stringify(bindingPayload)
              }
            >
              {busy === "binding-create" ? "Publishing…" : "Publish binding"}
            </Button>
          </>
        }
      >
        <div className="stack">
          {bindingFormError ? (
            <div className="callout callout-danger" role="alert">
              <AlertTriangle size={16} />
              <div>{bindingFormError}</div>
            </div>
          ) : null}
          {bindingPreviewError ? (
            <div className="callout callout-danger" role="alert">
              <AlertTriangle size={16} />
              <div>{bindingPreviewError}</div>
            </div>
          ) : null}
          <Field label="Binding name">
            <input
              className="text-input"
              aria-label="Binding name"
              value={bindingForm.name}
              onChange={(event) => {
                setBindingForm((current) => ({ ...current, name: event.target.value }));
                invalidatePreview();
              }}
              placeholder="e.g. Dispatch memory"
            />
          </Field>
          <Field label="Store" hint="A binding chooses one registered store. Credentials remain server-side.">
            <select
              className="select-input"
              aria-label="Memory store"
              value={bindingForm.storeId}
              onChange={(event) => {
                const storeId = event.target.value;
                const store = storeById.get(storeId);
                const storeModes = store?.modes.length ? store.modes : (["exact", "lexical"] as MemoryMode[]);
                setBindingForm((current) => ({
                  ...current,
                  storeId,
                  allowedModes: storeModes.filter((mode) => mode === "exact" || mode === "lexical"),
                  defaultMode: storeModes.includes("lexical") ? "lexical" : storeModes[0] ?? "lexical",
                }));
                invalidatePreview();
              }}
            >
              <option value="">Choose a store…</option>
              {stores.map((store) => (
                <option key={store.id} value={store.id}>
                  {store.name} · {store.kind}
                </option>
              ))}
            </select>
          </Field>
          <div>
            <div className="field-label" style={{ marginBottom: 6 }}>Approved category versions</div>
            {categories.length === 0 ? (
              <div className="callout callout-info">
                <AlertTriangle size={16} />
                <div>Publish a category version under Categories before creating a binding.</div>
              </div>
            ) : (
              <div className="stack" style={{ gap: 6 }}>
                {categories.map((category) => {
                  const token = categoryToken(category.categoryId, versionOfCategory(category));
                  return (
                    <label key={token} className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={bindingForm.categories.includes(token)}
                        onChange={(event) => {
                          setBindingForm((current) => ({
                            ...current,
                            categories: event.target.checked
                              ? [...current.categories, token]
                              : current.categories.filter((entry) => entry !== token),
                          }));
                          invalidatePreview();
                        }}
                      />
                      <span>
                        {category.categoryId} <span className="mono">v{versionOfCategory(category)}</span>
                        <span className="muted"> · {category.subjects?.join(", ") || "subjects not set"}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
          <div>
            <div className="field-label" style={{ marginBottom: 6 }}>Allowed modes</div>
            <div className="row wrap">
              {(selectedBindingStore?.modes.length ? selectedBindingStore.modes : (["exact", "lexical"] as MemoryMode[])).map((mode) => (
                <label key={mode} className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={bindingForm.allowedModes.includes(mode)}
                    onChange={(event) => {
                      setBindingForm((current) => ({
                        ...current,
                        allowedModes: event.target.checked
                          ? [...current.allowedModes, mode]
                          : current.allowedModes.filter((entry) => entry !== mode),
                      }));
                      invalidatePreview();
                    }}
                  />
                  <span className="mono">{mode}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="section-grid" style={{ gridTemplateColumns: "repeat(3, 1fr)" }}>
            <Field label="Default mode" hint="Must be an allowed mode; unsupported defaults are blocked at preview.">
              <select
                className="select-input"
                aria-label="Default mode"
                value={bindingForm.defaultMode}
                onChange={(event) => {
                  setBindingForm((current) => ({ ...current, defaultMode: event.target.value as MemoryMode }));
                  invalidatePreview();
                }}
              >
                {MEMORY_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {mode}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Outage policy">
              <select
                className="select-input"
                aria-label="Outage policy"
                value={bindingForm.outage}
                onChange={(event) => {
                  setBindingForm((current) => ({ ...current, outage: event.target.value as "fail" | "omit" }));
                  invalidatePreview();
                }}
              >
                <option value="fail">Fail closed</option>
                <option value="omit">Omit optional memory</option>
              </select>
            </Field>
            <Field label="Max entries">
              <input
                className="text-input"
                aria-label="Max entries"
                type="number"
                min={1}
                value={bindingForm.maxEntries}
                onChange={(event) => {
                  setBindingForm((current) => ({ ...current, maxEntries: event.target.value }));
                  invalidatePreview();
                }}
              />
            </Field>
          </div>
          <div className="section-grid" style={{ gridTemplateColumns: "repeat(3, 1fr)" }}>
            <Field label="Max tokens">
              <input
                className="text-input"
                aria-label="Max tokens"
                type="number"
                min={0}
                value={bindingForm.maxTokens}
                onChange={(event) => {
                  setBindingForm((current) => ({ ...current, maxTokens: event.target.value }));
                  invalidatePreview();
                }}
              />
            </Field>
            <Field label="Min similarity" optional hint="Only for semantic or hybrid retrieval.">
              <input
                className="text-input"
                aria-label="Min similarity"
                type="number"
                step="0.05"
                min={-1}
                max={1}
                value={bindingForm.minSimilarity}
                onChange={(event) => {
                  setBindingForm((current) => ({ ...current, minSimilarity: event.target.value }));
                  invalidatePreview();
                }}
              />
            </Field>
            <div className="stack" style={{ justifyContent: "end", gap: 4 }}>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={bindingForm.required}
                  onChange={(event) => {
                    setBindingForm((current) => ({ ...current, required: event.target.checked }));
                    invalidatePreview();
                  }}
                />
                <span>Required for runs</span>
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={bindingForm.allowRemoteQueryText}
                  onChange={(event) => {
                    setBindingForm((current) => ({ ...current, allowRemoteQueryText: event.target.checked }));
                    invalidatePreview();
                  }}
                />
                <span>Allow remote query text</span>
              </label>
            </div>
          </div>

          {bindingPreview ? (
            <div className="card card-pad" style={{ background: "var(--surface-2)" }}>
              <div className="row-between" style={{ marginBottom: 8 }}>
                <strong>Preview</strong>
                <Badge tone={bindingPreview.ready ? "success" : "danger"}>
                  {bindingPreview.ready ? "Ready to publish" : "Blocked"}
                </Badge>
              </div>
              <BlockerList title="Binding blockers" blocks={bindingPreview.blockers ?? []} />
              <BlockerList title="Warnings" blocks={bindingPreview.warnings ?? []} />
              {bindingPreview.store ? (
                <div className="field-hint" style={{ marginTop: 8 }}>
                  Store: {bindingPreview.store.name ?? bindingPreview.store.id} · {bindingPreview.store.kind ?? ""} ·{" "}
                  {bindingPreview.store.status ?? "unknown"}
                  {bindingPreview.store.blockers?.length
                    ? ` · ${bindingPreview.store.blockers.length} store blocker(s)`
                    : ""}
                </div>
              ) : null}
              {bindingPreview.effective ? (
                <div className="field-hint" style={{ marginTop: 4 }}>
                  Effective: modes {(bindingPreview.effective.modes ?? []).join(", ") || "—"} · default{" "}
                  {bindingPreview.effective.defaultMode ?? "—"} · outage {bindingPreview.effective.outage ?? "—"} ·
                  remote query text {bindingPreview.effective.remoteQueryTextAllowed ? "allowed" : "denied"}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </Modal>
    </>
  );
}

function versionOfCategory(category: CategoryView): number {
  return category.version;
}

function StoresPanel({
  stores,
  healthByStore,
  busy,
  canManage,
  onTest,
  onRegister,
}: {
  stores: StoreView[];
  healthByStore: Record<string, StoreHealthView>;
  busy: string | null;
  canManage: boolean;
  onTest: (store: StoreView) => void;
  onRegister: () => void;
}) {
  if (stores.length === 0) {
    return (
      <EmptyState
        icon={<Database size={28} />}
        title="No memory stores registered"
        description="Register a logical memory store before publishing category versions and agent bindings."
        action={
          canManage ? (
            <Button variant="primary" onClick={onRegister}>
              <Plus size={15} /> Register store
            </Button>
          ) : undefined
        }
      />
    );
  }
  return (
    <div className="stack">
      {stores.map((store) => {
        const health = healthByStore[store.id];
        return (
          <section key={store.id} className="card card-pad">
            <div className="row-between wrap">
              <div className="row" style={{ gap: 10 }}>
                <span className="workspace-avatar" aria-hidden="true">
                  <Server size={18} />
                </span>
                <div>
                  <div className="card-title">{store.name}</div>
                  <div className="cell-sub">
                    <span className="mono">{store.kind}</span> · {store.modes.join(", ")} ·{" "}
                    {store.durability ?? "durability unknown"}
                  </div>
                </div>
              </div>
              <div className="row wrap">
                <Badge tone={statusTone(store.status)}>{store.status ?? "active"}</Badge>
                <Badge tone="neutral">{store.secretRef ? `secretRef ${store.secretRef}` : "no secret"}</Badge>
                {canManage ? (
                  <Button size="sm" variant="secondary" onClick={() => onTest(store)} disabled={busy === `test:${store.id}`}>
                    {busy === `test:${store.id}` ? "Testing…" : "Test health"}
                  </Button>
                ) : null}
              </div>
            </div>
            {health ? (
              <div style={{ marginTop: 12 }}>
                <div className="row wrap">
                  <Badge tone={statusTone(health.status)}>Health: {health.status ?? "unknown"}</Badge>
                  {typeof health.indexReady === "boolean" ? (
                    <Badge tone={health.indexReady ? "success" : "warning"}>
                      Index {health.indexReady ? "ready" : "not ready"}
                    </Badge>
                  ) : null}
                  {health.secretReference ? (
                    <span className="field-hint">
                      Secret ref {health.secretReference.configured ? "configured" : "not configured"}
                      {health.secretReference.available ? " · available" : " · unavailable"}
                    </span>
                  ) : null}
                </div>
                {health.checks && health.checks.length > 0 ? (
                  <div className="field-hint" style={{ marginTop: 6 }}>
                    Checks: {health.checks.map((check) => `${check.name ?? "check"} ${check.status ?? "?"}`).join(" · ")}
                  </div>
                ) : null}
                <BlockerList title="Store health blockers" blocks={health.blockers ?? []} />
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

function CategoriesPanel({
  categories,
  versionsByCategory,
  busy,
  canManage,
  onShowVersions,
  onPublish,
}: {
  categories: CategoryView[];
  versionsByCategory: Record<string, CategoryView[]>;
  busy: string | null;
  canManage: boolean;
  onShowVersions: (category: CategoryView) => void;
  onPublish: () => void;
}) {
  if (categories.length === 0) {
    return (
      <EmptyState
        icon={<Layers size={28} />}
        title="No memory categories published"
        description="Publish an immutable category version with its schema, keys, retention and recall budgets before creating bindings."
        action={
          canManage ? (
            <Button variant="primary" onClick={onPublish}>
              <Plus size={15} /> Publish category
            </Button>
          ) : undefined
        }
      />
    );
  }
  return (
    <div className="stack">
      {categories.map((category) => {
        const latestVersion = versionOfCategory(category);
        const versions = versionsByCategory[category.categoryId];
        const busyVersions = busy === `versions:${category.categoryId}`;
        return (
          <section key={`${category.categoryId}-${latestVersion}`} className="card card-pad">
            <div className="row-between wrap">
              <div>
                <div className="card-title">
                  <span className="mono">{category.categoryId}</span>{" "}
                  <Badge tone="accent">v{latestVersion}</Badge>
                </div>
                <div className="cell-sub">
                  Immutable · subjects {category.subjects?.join(", ") || "—"} · retention {category.retentionDays ?? "—"} days ·
                  recall {category.recall?.maxEntries ?? "—"} / {category.recall?.maxTokens ?? "—"} tokens
                </div>
              </div>
              <div className="row wrap">
                <Badge tone={statusTone(category.status)}>{category.status ?? "published"}</Badge>
                <span className="field-hint mono" title={category.digest}>
                  digest {shortDigest(category.digest)}
                </span>
                <Button size="sm" variant="secondary" onClick={() => onShowVersions(category)} disabled={busyVersions}>
                  <History size={14} /> {versions ? "Hide versions" : "Versions"}
                </Button>
              </div>
            </div>
            {versions ? (
              <div style={{ marginTop: 12 }}>
                <div className="field-label">Published versions (read-only)</div>
                <div className="stack" style={{ gap: 8, marginTop: 6 }}>
                  {versions.map((version) => (
                    <div key={version.version} className="muted-box row-between wrap" style={{ alignItems: "center" }}>
                      <div>
                        <strong className="mono">v{version.version}</strong>{" "}
                        <span className="field-hint">
                          {version.subjects?.join(", ") || "—"} · {formatTime(version.createdAt)}
                        </span>
                      </div>
                      <span className="field-hint mono">{shortDigest(version.digest)}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

function BindingsPanel({
  bindings,
  storeById,
  agentsUsingBinding,
  canManage,
  onNew,
}: {
  bindings: BindingView[];
  storeById: Map<string, StoreView>;
  agentsUsingBinding: (bindingId: string) => Array<{ id: string; name: string }>;
  canManage: boolean;
  onNew: () => void;
}) {
  if (bindings.length === 0) {
    return (
      <EmptyState
        icon={<KeyRound size={28} />}
        title="No memory bindings yet"
        description="Preview and publish a binding to connect an approved category version to a registered store for agent runs."
        action={
          canManage ? (
            <Button variant="primary" onClick={onNew}>
              <Plus size={15} /> New binding
            </Button>
          ) : undefined
        }
      />
    );
  }
  return (
    <div className="stack">
      {bindings.map((binding) => {
        const store = storeById.get(binding.storeId);
        const agents = agentsUsingBinding(binding.id);
        return (
          <section key={binding.id} className="card card-pad">
            <div className="row-between wrap">
              <div>
                <div className="card-title">{binding.name}</div>
                <div className="cell-sub">
                  <span className="mono">{binding.id}</span> · revision {binding.revision ?? 1} · store{" "}
                  {store?.name ?? binding.storeId}
                </div>
              </div>
              <div className="row wrap">
                <Badge tone={statusTone(binding.status)}>{binding.status ?? "active"}</Badge>
                <Badge tone="neutral">
                  {binding.allowedModes?.join(", ") || "no modes"} · default {binding.defaultMode ?? "—"}
                </Badge>
              </div>
            </div>
            <div className="section-grid" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))", marginTop: 12 }}>
              <div>
                <div className="field-label">Dependencies</div>
                <div className="field-hint">
                  Store: {store ? `${store.name} (${store.kind})` : binding.storeId}
                </div>
                <div className="field-hint">
                  Categories:{" "}
                  {(binding.categories ?? []).map((ref) => `${ref.categoryId}@v${ref.version}`).join(", ") || "—"}
                </div>
              </div>
              <div>
                <div className="field-label">Failure policy</div>
                <div className="field-hint">
                  {binding.outage === "omit" ? "Omit optional memory on outage" : "Fail closed on outage"}
                </div>
                <div className="field-hint">
                  Required: {binding.required !== false ? "yes" : "no"} · remote query text{" "}
                  {binding.allowRemoteQueryText ? "allowed" : "denied"}
                </div>
              </div>
              <div>
                <div className="field-label">Agent assignments</div>
                <div className="field-hint">
                  {agents.length === 0
                    ? "No agents use this binding yet."
                    : `${agents.length} agent(s): ${agents.map((agent) => agent.name).join(", ")}`}
                </div>
                {binding.limits ? (
                  <div className="field-hint" style={{ marginTop: 4 }}>
                    Limits: {Object.entries(binding.limits).map(([key, value]) => `${key}=${String(value)}`).join(", ")}
                  </div>
                ) : null}
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
}

export function MemoryScreenDisabledNote() {
  return (
    <div className="callout callout-info">
      <CheckCircle2 size={16} />
      <div>Memory configuration is available to workspace managers with the memory:manage permission.</div>
    </div>
  );
}
