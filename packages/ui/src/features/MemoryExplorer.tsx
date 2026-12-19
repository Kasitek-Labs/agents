import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  ClipboardCopy,
  Database,
  Eye,
  Pencil,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { apiV1, errorMessage } from "../api.js";
import { useAgentsUi } from "../context.js";
import { Badge, Button, EmptyState, Field, Modal } from "../primitives.js";

interface ExplorerStore {
  id: string;
  name: string;
  kind: string;
}

interface RecordRow extends Record<string, unknown> {
  id: string;
  storeId?: string;
  subject?: { type?: string; id?: string };
  categoryId?: string;
  categoryVersion?: number;
  key?: string;
  generation?: number;
  revision?: number;
  value?: unknown;
  source?: { type?: string; id?: string; occurredAt?: string } | Record<string, unknown>;
  recordedAt?: string;
  validFrom?: string;
  validTo?: string;
  expiresAt?: string;
}

interface DeletionStatus {
  id: string;
  status?: string;
  attempts?: number;
  completedAt?: string;
  operationId?: string;
}

function currentVersion(record: RecordRow): string {
  return `g${Number(record.generation ?? 1)}.r${Number(record.revision ?? 1)}`;
}

function operationId(prefix: string): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}-${random}`;
}

function pretty(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function displayDate(iso: unknown): string {
  if (typeof iso !== "string") return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function safeParseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, error: "Value must be valid JSON." };
  }
}

export function MemoryExplorer({
  stores,
  canExplore,
  runtimeMode,
  tenantId,
}: {
  stores: ExplorerStore[];
  canExplore: boolean;
  runtimeMode: "fixture" | "live";
  tenantId: string;
}) {
  const { pushToast, session, isAdmin } = useAgentsUi();
  const [storeId, setStoreId] = useState(stores[0]?.id ?? "");
  const [subjectType, setSubjectType] = useState("customer");
  const [subjectId, setSubjectId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [limit, setLimit] = useState("25");
  const [records, setRecords] = useState<RecordRow[]>([]);
  const [recallText, setRecallText] = useState("");
  const [recallItems, setRecallItems] = useState<RecordRow[]>([]);
  const [recallMeta, setRecallMeta] = useState<{ estimatedTokens?: number; truncated?: boolean; formatted?: string } | null>(null);
  const [pageInfo, setPageInfo] = useState<{ nextCursor: string | null; truncated: boolean }>({ nextCursor: null, truncated: false });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [deletionStatus, setDeletionStatus] = useState<DeletionStatus | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [correctTarget, setCorrectTarget] = useState<RecordRow | null>(null);
  const [correctValue, setCorrectValue] = useState("");
  const [correctSourceType, setCorrectSourceType] = useState("conversation-event");
  const [correctSourceId, setCorrectSourceId] = useState("");
  const [correctOperationId, setCorrectOperationId] = useState("");
  const [correctError, setCorrectError] = useState<string | null>(null);
  const [correctConflict, setCorrectConflict] = useState(false);

  const [forgetTarget, setForgetTarget] = useState<RecordRow | null>(null);
  const [forgetOperationId, setForgetOperationId] = useState("");
  const [forgetError, setForgetError] = useState<string | null>(null);

  useEffect(() => {
    if (!storeId && stores[0]?.id) setStoreId(stores[0].id);
  }, [storeId, stores]);

  // A workspace/session change must never leave previously read memory facts on screen.
  useEffect(() => {
    setRecords([]);
    setRecallItems([]);
    setRecallMeta(null);
    setPageInfo({ nextCursor: null, truncated: false });
    setDeletionStatus(null);
    setError(null);
    setCorrectTarget(null);
    setForgetTarget(null);
  }, [tenantId, runtimeMode]);

  const grants = session?.grants ?? [];
  const hasGrant = (permission: string) =>
    Boolean(isAdmin || session?.role === "admin" || grants.some((grant) => grant === "*" || grant === "memory:*" || grant === permission));
  const canWrite = hasGrant("memory:write");
  const canForget = hasGrant("memory:forget");
  const queryString = useCallback(
    (cursor?: string | null) => {
      const query = new URLSearchParams({
        storeId: storeId.trim(),
        subjectType: subjectType.trim(),
        subjectId: subjectId.trim(),
        limit: String(Number(limit) || 25),
      });
      if (categoryId.trim()) query.set("categoryId", categoryId.trim());
      if (cursor) query.set("cursor", cursor);
      return query.toString();
    },
    [categoryId, limit, storeId, subjectId, subjectType],
  );

  const loadRecords = async (cursor?: string) => {
    if (!canExplore) return;
    const targetStore = storeId.trim();
    const targetSubjectType = subjectType.trim();
    const targetSubjectId = subjectId.trim();
    if (!targetStore || !targetSubjectType || !targetSubjectId) {
      setError("Store ID, subject type and subject ID are required to inspect memory.");
      setRecords([]);
      setRecallItems([]);
      return;
    }
    setBusy(cursor ? "more" : "list");
    setError(null);
    if (!cursor) {
      setRecords([]);
      setRecallItems([]);
    }
    try {
      const payload = await apiV1<{
        records?: RecordRow[];
        nextCursor?: string | null;
        truncated?: boolean;
      }>("GET", `/v1/memory/records?${queryString(cursor)}`);
      const nextRecords = payload.records ?? [];
      setRecords((current) => (cursor ? [...current, ...nextRecords] : nextRecords));
      setPageInfo({
        nextCursor: payload.nextCursor ?? null,
        truncated: payload.truncated === true,
      });
      if (!cursor) setRecallItems([]);
    } catch (loadError) {
      setRecords([]);
      setRecallItems([]);
      setPageInfo({ nextCursor: null, truncated: false });
      setError(errorMessage(loadError));
    } finally {
      setBusy(null);
    }
  };

  const runRecall = async () => {
    if (!canExplore) return;
    if (!storeId.trim() || !subjectType.trim() || !subjectId.trim()) {
      setError("Store ID, subject type and subject ID are required to recall memory.");
      return;
    }
    setBusy("recall");
    setError(null);
    try {
      const payload = await apiV1<{
        items?: RecordRow[];
        estimatedTokens?: number;
        truncated?: boolean;
        formatted?: string;
      }>("POST", "/v1/memory/recall", {
        storeId: storeId.trim(),
        subject: { type: subjectType.trim(), id: subjectId.trim() },
        text: recallText,
        limit: 20,
        maxTokens: 800,
        ...(categoryId.trim() ? { categories: [categoryId.trim()] } : {}),
      });
      setRecallItems(payload.items ?? []);
      setRecallMeta({
        estimatedTokens: payload.estimatedTokens,
        truncated: payload.truncated === true,
        formatted: payload.formatted,
      });
    } catch (recallError) {
      setRecallItems([]);
      setRecallMeta(null);
      setError(errorMessage(recallError));
    } finally {
      setBusy(null);
    }
  };

  const refreshDeletion = async (id: string) => {
    setBusy("deletion");
    try {
      const payload = await apiV1<{ deletion?: DeletionStatus }>(
        "GET",
        `/v1/memory/deletions/${encodeURIComponent(id)}`,
      );
      if (payload.deletion) setDeletionStatus(payload.deletion);
    } catch (deletionError) {
      setError(errorMessage(deletionError));
    } finally {
      setBusy(null);
    }
  };

  const openCorrect = (record: RecordRow) => {
    setCorrectTarget(record);
    setCorrectValue(pretty(record.value));
    const source = (record.source ?? {}) as Record<string, unknown>;
    setCorrectSourceType(typeof source.type === "string" ? source.type : "conversation-event");
    setCorrectSourceId(typeof source.id === "string" ? source.id : "");
    setCorrectOperationId(operationId("ui-correct"));
    setCorrectError(null);
    setCorrectConflict(false);
  };

  const submitCorrect = async () => {
    if (!correctTarget || busy) return;
    const parsed = safeParseJson(correctValue);
    if (!parsed.ok) {
      setCorrectError(parsed.error);
      return;
    }
    if (!correctSourceType.trim() || !correctSourceId.trim()) {
      setCorrectError("Source type and source ID are required to record provenance.");
      return;
    }
    setBusy("correct");
    setCorrectError(null);
    setCorrectConflict(false);
    try {
      await apiV1<{ receipt?: Record<string, unknown> }>(
        "PATCH",
        `/v1/memory/records/${encodeURIComponent(correctTarget.id)}`,
        {
          value: parsed.value,
          source: { type: correctSourceType.trim(), id: correctSourceId.trim() },
        },
        {
          headers: {
            "If-Match": `"${currentVersion(correctTarget)}"`,
            "Idempotency-Key": correctOperationId,
          },
        },
      );
      setCorrectTarget(null);
      pushToast("Memory record corrected. The new revision is now visible.");
      await loadRecords();
    } catch (correctFailure) {
      if (correctFailure && typeof correctFailure === "object" && "status" in correctFailure && (correctFailure as { status?: number }).status === 412) {
        setCorrectConflict(true);
        setCorrectError("This record changed since you opened it. Nothing was overwritten — reload the latest revision before retrying.");
      } else if (correctFailure && typeof correctFailure === "object" && "status" in correctFailure && (correctFailure as { status?: number }).status === 404) {
        setCorrectError("This record is no longer visible (expired or forgotten). Reload the list.");
      } else {
        setCorrectError(errorMessage(correctFailure));
      }
    } finally {
      setBusy(null);
    }
  };

  const openForget = (record: RecordRow) => {
    setForgetTarget(record);
    setForgetOperationId(operationId("ui-forget"));
    setForgetError(null);
  };

  const submitForget = async () => {
    if (!forgetTarget || busy) return;
    setBusy("forget");
    setForgetError(null);
    try {
      const payload = await apiV1<{ receipt?: DeletionStatus }>(
        "DELETE",
        `/v1/memory/records/${encodeURIComponent(forgetTarget.id)}`,
        undefined,
        {
          headers: {
            "If-Match": `"${currentVersion(forgetTarget)}"`,
            "Idempotency-Key": forgetOperationId,
          },
        },
      );
      const { id } = forgetTarget;
      setRecords((current) => current.filter((record) => record.id !== id));
      setRecallItems((current) => current.filter((item) => item.id !== id));
      setCorrectTarget((current) => (current?.id === id ? null : current));
      setForgetTarget(null);
      const receipt = payload.receipt;
      if (receipt) {
        setDeletionStatus({
          id,
          status: receipt.status ?? "pending",
          attempts: receipt.attempts ?? 0,
          completedAt: receipt.completedAt,
          operationId: receipt.operationId,
        });
      }
      pushToast("Memory record forgotten. Cleanup is still pending; the value is already hidden.");
      if (receipt) await refreshDeletion(id);
    } catch (forgetFailure) {
      if (forgetFailure && typeof forgetFailure === "object" && "status" in forgetFailure && (forgetFailure as { status?: number }).status === 412) {
        setForgetError("This record changed since you opened it. Nothing was deleted — reload the latest revision before retrying.");
      } else if (forgetFailure && typeof forgetFailure === "object" && "status" in forgetFailure && (forgetFailure as { status?: number }).status === 404) {
        setForgetError("This record is no longer visible. Reload the list.");
      } else {
        setForgetError(errorMessage(forgetFailure));
      }
    } finally {
      setBusy(null);
    }
  };

  const copyRecordId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((current) => (current === id ? null : current)), 1500);
    } catch {
      // Clipboard may be unavailable in hardened browsers.
    }
  };

  if (runtimeMode === "fixture") {
    return (
      <div className="callout callout-info">
        <Database size={16} />
        <div>
          The memory explorer reads live workspace memory through the Agents API. Switch to a connected workspace to
          inspect permitted facts; Product Lab and fixture mode never include customer memory.
        </div>
      </div>
    );
  }
  if (!canExplore) {
    return (
      <EmptyState
        icon={<ShieldCheck size={28} />}
        title="Record access is not enabled for this role"
        description="This role can configure memory but cannot inspect, correct or forget records. Ask a workspace owner for memory:read, memory:write or memory:forget access."
      />
    );
  }

  return (
    <div className="stack">
      <div className="callout callout-info">
        <ShieldCheck size={16} />
        <div>
          <strong>Memory and transcripts are separate.</strong> Forgetting a memory hides it from recall immediately;
          copies already present in conversation transcripts, tool logs or previous model outputs remain subject to the
          separate transcript and audit retention policy.
        </div>
      </div>

      {deletionStatus ? (
        <div className="callout callout-info" role="status">
          <AlertTriangle size={16} />
          <div>
            <strong>Record {deletionStatus.id} is hidden.</strong> Cleanup status:{" "}
            <Badge tone={deletionStatus.status === "complete" ? "success" : deletionStatus.status === "failed-retryable" ? "danger" : "warning"}>
              {deletionStatus.status ?? "pending"}
            </Badge>{" "}
            · attempts {deletionStatus.attempts ?? 0}
            {deletionStatus.completedAt ? ` · completed ${displayDate(deletionStatus.completedAt)}` : ""}
            <div className="row wrap" style={{ marginTop: 8 }}>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void refreshDeletion(deletionStatus.id)}
                disabled={busy === "deletion"}
              >
                <RefreshCw size={14} /> {busy === "deletion" ? "Refreshing…" : "Refresh cleanup status"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <section className="card card-pad">
        <h2 className="card-title" style={{ marginBottom: 10 }}>Scoped memory explorer</h2>
        <p className="card-subtitle" style={{ marginBottom: 12 }}>
          Every lookup is checked against the current session and grants. Another workspace or a denied request returns
          no records.
        </p>
        <div className="section-grid" style={{ gridTemplateColumns: "repeat(2, minmax(0, 1fr))" }}>
          <Field label="Memory store" hint={stores.length === 0 ? "Enter the store id from your Agents administrator." : "Registered store in this workspace."}>
            {stores.length > 0 ? (
              <select
                className="select-input"
                aria-label="Explorer memory store"
                value={storeId}
                onChange={(event) => setStoreId(event.target.value)}
              >
                <option value="">Choose a store…</option>
                {stores.map((store) => (
                  <option key={store.id} value={store.id}>
                    {store.name} · {store.kind}
                  </option>
                ))}
              </select>
            ) : (
              <input
                className="text-input"
                aria-label="Explorer memory store"
                value={storeId}
                onChange={(event) => setStoreId(event.target.value)}
                placeholder="memstore_..."
              />
            )}
          </Field>
          <Field label="Category filter" optional hint="Restrict results to one published category.">
            <input
              className="text-input"
              aria-label="Explorer category filter"
              value={categoryId}
              onChange={(event) => setCategoryId(event.target.value)}
              placeholder="appointment-preferences"
            />
          </Field>
          <Field label="Subject type">
            <input
              className="text-input"
              aria-label="Explorer subject type"
              value={subjectType}
              onChange={(event) => setSubjectType(event.target.value)}
              placeholder="customer"
            />
          </Field>
          <Field label="Subject ID">
            <input
              className="text-input"
              aria-label="Explorer subject ID"
              value={subjectId}
              onChange={(event) => setSubjectId(event.target.value)}
              placeholder="c42"
            />
          </Field>
          <Field label="Page size">
            <input
              className="text-input"
              aria-label="Explorer page size"
              type="number"
              min={1}
              max={100}
              value={limit}
              onChange={(event) => setLimit(event.target.value)}
            />
          </Field>
        </div>
        <div className="row wrap" style={{ marginTop: 12 }}>
          <Button variant="primary" onClick={() => void loadRecords()} disabled={busy !== null}>
            <Eye size={15} /> {busy === "list" ? "Loading…" : "Inspect permitted records"}
          </Button>
          <Button
            variant="secondary"
            onClick={() => void loadRecords(pageInfo.nextCursor ?? undefined)}
            disabled={busy !== null || !pageInfo.nextCursor}
          >
            Load next page
          </Button>
        </div>
        <div className="row wrap" style={{ marginTop: 12, alignItems: "flex-end" }}>
          <div style={{ flex: "1 1 260px" }}>
            <Field label="Recall probe" hint="Runs the same scoped lexical recall a managed run may use.">
              <input
                className="text-input"
                aria-label="Explorer recall text"
                value={recallText}
                onChange={(event) => setRecallText(event.target.value)}
                placeholder="morning"
              />
            </Field>
          </div>
          <Button variant="secondary" onClick={() => void runRecall()} disabled={busy !== null}>
            <Search size={15} /> {busy === "recall" ? "Recalling…" : "Recall"}
          </Button>
        </div>
        {error ? (
          <div className="callout callout-danger" role="alert" style={{ marginTop: 10 }}>
            <AlertTriangle size={16} />
            <div>{error}</div>
          </div>
        ) : null}
      </section>

      {recallMeta ? (
        <section className="card card-pad">
          <div className="row-between wrap" style={{ marginBottom: 8 }}>
            <h2 className="card-title">Recall result</h2>
            <Badge tone="neutral">
              {recallItems.length} item(s) · ~{recallMeta.estimatedTokens ?? 0} tokens
              {recallMeta.truncated ? " · truncated" : ""}
            </Badge>
          </div>
          {recallItems.length === 0 ? (
            <p className="muted">No permitted records matched this probe.</p>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {recallItems.map((item) => (
                <div key={`recall-${item.id}`} className="muted-box">
                  <div className="row-between wrap">
                    <span className="mono">{item.id}</span>
                    <Badge tone="accent">{item.reasonCode ? String(item.reasonCode) : "match"}</Badge>
                  </div>
                  <div className="field-hint">
                    {item.categoryId}@{item.categoryVersion} · {item.key} · g{item.generation}.r{item.revision}
                  </div>
                  <pre className="mono" style={{ whiteSpace: "pre-wrap", margin: "8px 0 0", fontSize: 12 }}>
                    {pretty(item.value)}
                  </pre>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}

      <section className="stack">
        {records.length === 0 ? (
          <EmptyState
            icon={<Database size={28} />}
            title={busy === "list" ? "Loading permitted records…" : "No visible memory records"}
            description={
              error
                ? "The lookup failed; no prior records are kept on screen."
                : "Choose a store and subject, then inspect permitted records. Temporary or unavailable stores return no values."
            }
          />
        ) : (
          records.map((record) => (
            <article key={record.id} className="card card-pad">
              <div className="row-between wrap" style={{ alignItems: "flex-start" }}>
                <div>
                  <div className="card-title">
                    <span className="mono">{record.categoryId}</span>{" "}
                    <Badge tone="neutral">v{record.categoryVersion}</Badge>{" "}
                    <span className="mono">{record.key}</span>
                  </div>
                  <div className="cell-sub">
                    <span className="mono">{record.id}</span> · version{" "}
                    <span className="mono">{currentVersion(record)}</span> · subject{" "}
                    {record.subject?.type}/{record.subject?.id}
                  </div>
                </div>
                <div className="row wrap">
                  <Badge tone="success">active</Badge>
                  <Button size="sm" variant="secondary" onClick={() => void copyRecordId(record.id)}>
                    <ClipboardCopy size={14} /> {copiedId === record.id ? "Copied" : "Copy ID"}
                  </Button>
                </div>
              </div>
              <div className="section-grid" style={{ gridTemplateColumns: "minmax(0, 1.2fr) minmax(0, 0.8fr)", marginTop: 12 }}>
                <div>
                  <div className="field-label">Value</div>
                  <pre className="mono" style={{ whiteSpace: "pre-wrap", margin: "4px 0 0", fontSize: 12 }}>
                    {pretty(record.value)}
                  </pre>
                </div>
                <div>
                  <div className="field-label">Provenance and retention</div>
                  <div className="field-hint">Source: {pretty(record.source)}</div>
                  <div className="field-hint">Recorded: {displayDate(record.recordedAt)}</div>
                  <div className="field-hint">Valid: {displayDate(record.validFrom)} → {record.validTo ? displayDate(record.validTo) : "open"}</div>
                  <div className="field-hint">Expires: {displayDate(record.expiresAt)}</div>
                </div>
              </div>
              <div className="row wrap" style={{ marginTop: 12 }}>
                {canWrite ? (
                  <Button size="sm" variant="secondary" onClick={() => openCorrect(record)}>
                    <Pencil size={14} /> Correct
                  </Button>
                ) : null}
                {canForget ? (
                  <Button size="sm" variant="danger" onClick={() => openForget(record)}>
                    <Trash2 size={14} /> Forget
                  </Button>
                ) : null}
              </div>
            </article>
          ))
        )}
      </section>

      <Modal
        open={correctTarget !== null}
        title="Correct memory record"
        description="The write is conditional on the revision you inspected. A concurrent change returns a conflict and never overwrites silently."
        onClose={() => setCorrectTarget(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setCorrectTarget(null)}>
              Cancel
            </Button>
            {correctConflict ? (
              <Button
                variant="secondary"
                onClick={() => {
                  setCorrectTarget(null);
                  void loadRecords();
                }}
              >
                Reload latest
              </Button>
            ) : null}
            <Button variant="primary" onClick={() => void submitCorrect()} disabled={busy === "correct" || correctConflict}>
              {busy === "correct" ? "Saving…" : "Save correction"}
            </Button>
          </>
        }
      >
        {correctTarget ? (
          <div className="stack">
            {correctError ? (
              <div className="callout callout-danger" role="alert">
                <AlertTriangle size={16} />
                <div>{correctError}</div>
              </div>
            ) : null}
            <div className="field-hint">
              <span className="mono">{correctTarget.id}</span> · expected <span className="mono">{currentVersion(correctTarget)}</span>
            </div>
            <Field label="Value (JSON)">
              <textarea
                className="textarea-input"
                aria-label="Corrected memory value"
                style={{ fontFamily: "var(--font-mono)", fontSize: 12, minHeight: 140 }}
                value={correctValue}
                onChange={(event) => setCorrectValue(event.target.value)}
                spellCheck={false}
              />
            </Field>
            <div className="section-grid" style={{ gridTemplateColumns: "1fr 1fr" }}>
              <Field label="Source type">
                <input
                  className="text-input"
                  aria-label="Correction source type"
                  value={correctSourceType}
                  onChange={(event) => setCorrectSourceType(event.target.value)}
                />
              </Field>
              <Field label="Source ID">
                <input
                  className="text-input"
                  aria-label="Correction source ID"
                  value={correctSourceId}
                  onChange={(event) => setCorrectSourceId(event.target.value)}
                />
              </Field>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={forgetTarget !== null}
        title="Forget memory record"
        description="The record becomes immediately hidden from list, inspect and recall. Physical cleanup may continue in the background."
        onClose={() => setForgetTarget(null)}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setForgetTarget(null)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void submitForget()} disabled={busy === "forget"}>
              {busy === "forget" ? "Forgetting…" : "Forget record"}
            </Button>
          </>
        }
      >
        {forgetTarget ? (
          <div className="stack">
            {forgetError ? (
              <div className="callout callout-danger" role="alert">
                <AlertTriangle size={16} />
                <div>{forgetError}</div>
              </div>
            ) : null}
            <p>
              Forget <span className="mono">{forgetTarget.id}</span> at expected version{" "}
              <span className="mono">{currentVersion(forgetTarget)}</span>?
            </p>
            <p className="field-hint">
              Already-delivered transcript text, tool logs and previous model answers are separate records and follow
              their own retention policy.
            </p>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
