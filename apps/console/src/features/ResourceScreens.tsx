import { useEffect, useState } from "react";
import { AlertTriangle, BookOpen, BarChart3, CheckCircle2, Clock3, FlaskConical, Info, Workflow } from "lucide-react";
import { useConsole } from "../app/store";
import { apiV1, apiV1Binary, errorMessage } from "../app/api";
import { Badge, Button, EmptyState, Field, Modal } from "../components/ui";

const fixtureCollections = [
  {
    id: "kb_growth_playbooks",
    name: "Growth playbooks",
    docs: 12,
    size: "84 pages",
    status: "Ready" as const,
    updated: "Today, 09:20",
    usedBy: ["Campaign Strategist", "Content Writer", "Proposal Drafter"],
  },
  {
    id: "kb_brand_voice",
    name: "Brand voice",
    docs: 4,
    size: "18 pages",
    status: "Ready" as const,
    updated: "15 Dec, 14:10",
    usedBy: ["Campaign Strategist", "Content Writer"],
  },
  {
    id: "kb_support_macros",
    name: "Support macros",
    docs: 26,
    size: "64 pages",
    status: "Ready" as const,
    updated: "Today, 08:05",
    usedBy: ["Support Triage"],
  },
  {
    id: "kb_appointment_policy",
    name: "Appointment policy",
    docs: 6,
    size: "22 pages",
    status: "Indexing" as const,
    updated: "Just now",
    usedBy: ["Appointment Recovery"],
  },
];

export function KnowledgeScreen() {
  const { fixtureMode, navigate, runtimeMode, knowledgeBases, permissions, refresh, pushToast } = useConsole();
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [createError, setCreateError] = useState("");
  const [creating, setCreating] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [targetKb, setTargetKb] = useState("");
  const [docTitle, setDocTitle] = useState("");
  const [docText, setDocText] = useState("");
  const [uploadError, setUploadError] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState("");
  const [uploadMode, setUploadMode] = useState<"text" | "file">("text");
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [selectedKb, setSelectedKb] = useState<string | null>(null);
  const [documents, setDocuments] = useState<Array<Record<string, unknown>>>([]);
  const [documentsLoading, setDocumentsLoading] = useState(false);
  const [documentsError, setDocumentsError] = useState<string | null>(null);
  const [docActionError, setDocActionError] = useState<string | null>(null);
  const [deleteDocTarget, setDeleteDocTarget] = useState<Record<string, unknown> | null>(null);
  const [docActionBusy, setDocActionBusy] = useState(false);
  const canManage = runtimeMode === "fixture" ? true : permissions.author;

  const loadDocuments = async (kbId: string) => {
    setSelectedKb(kbId);
    setDocumentsLoading(true);
    setDocumentsError(null);
    setDocActionError(null);
    try {
      const payload = await apiV1<{ documents?: Array<Record<string, unknown>> }>(
        "GET",
        `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents?limit=50&includeExpired=true`,
      );
      setDocuments(payload.documents ?? []);
    } catch (error) {
      setDocumentsError(errorMessage(error));
      setDocuments([]);
    } finally {
      setDocumentsLoading(false);
    }
  };

  const reindexDocument = async (documentId: string) => {
    if (!selectedKb || docActionBusy) return;
    setDocActionBusy(true);
    setDocActionError(null);
    try {
      await apiV1("POST", `/v1/knowledge-bases/${encodeURIComponent(selectedKb)}/documents/${encodeURIComponent(documentId)}/reindex`, {});
      pushToast("Reindex requested. Ingestion progress updates on refresh.");
      await loadDocuments(selectedKb);
      await refresh();
    } catch (error) {
      setDocActionError(errorMessage(error));
    } finally {
      setDocActionBusy(false);
    }
  };

  const deleteDocument = async () => {
    if (!selectedKb || !deleteDocTarget || docActionBusy) return;
    const documentId = String(deleteDocTarget.id ?? "");
    setDocActionBusy(true);
    setDocActionError(null);
    try {
      await apiV1("DELETE", `/v1/knowledge-bases/${encodeURIComponent(selectedKb)}/documents/${encodeURIComponent(documentId)}`);
      setDeleteDocTarget(null);
      await loadDocuments(selectedKb);
      await refresh();
      pushToast("Document deleted from the collection.");
    } catch (error) {
      setDocActionError(errorMessage(error));
    } finally {
      setDocActionBusy(false);
    }
  };

  const openUpload = (kbId?: string) => {
    setTargetKb(kbId ?? knowledgeBases[0]?.id ?? "");
    setDocTitle("");
    setDocText("");
    setUploadError("");
    setUploadStatus("");
    setUploadMode("text");
    setUploadFile(null);
    setUploadOpen(true);
  };

  const createCollection = async () => {
    if (creating) return;
    const name = newName.trim();
    if (!name) {
      setCreateError("Enter a collection name.");
      return;
    }
    setCreating(true);
    setCreateError("");
    try {
      await apiV1("POST", "/v1/knowledge-bases", { name });
      await refresh();
      setCreateOpen(false);
      setNewName("");
      pushToast(`Collection “${name}” created.`);
    } catch (error) {
      setCreateError(errorMessage(error));
    } finally {
      setCreating(false);
    }
  };

  const uploadDocument = async () => {
    if (uploading) return;
    if (!targetKb) {
      setUploadError("Choose a collection first.");
      return;
    }
    let bytes: Uint8Array;
    let filename: string;
    let mimeType: string;
    if (uploadMode === "file") {
      if (!uploadFile) {
        setUploadError("Choose a file to upload.");
        return;
      }
      bytes = new Uint8Array(await uploadFile.arrayBuffer());
      filename = uploadFile.name;
      mimeType = uploadFile.type || "application/octet-stream";
    } else {
      const text = docText.trim();
      if (!text) {
        setUploadError("Paste some text to add to the collection.");
        return;
      }
      filename = `${(docTitle.trim() || "note").replace(/[^A-Za-z0-9._-]+/g, "-")}.txt`;
      bytes = new TextEncoder().encode(text);
      mimeType = "text/plain";
    }
    const partSize = 8 * 1024 * 1024;
    const partsTotal = Math.max(1, Math.ceil(bytes.length / partSize));
    setUploading(true);
    setUploadError("");
    setUploadStatus("Creating upload session…");
    try {
      const sessionResponse = await apiV1<{ uploadSession?: { id?: string }; id?: string }>(
        "POST",
        `/v1/knowledge-bases/${encodeURIComponent(targetKb)}/upload-sessions`,
        { filename, mimeType, sizeBytes: bytes.length, partsTotal },
      );
      const sessionId = sessionResponse.uploadSession?.id ?? sessionResponse.id;
      if (!sessionId) throw new Error("Upload session was not created.");
      for (let partNumber = 1; partNumber <= partsTotal; partNumber += 1) {
        const startOffset = (partNumber - 1) * partSize;
        const endOffset = Math.min(bytes.length, startOffset + partSize);
        setUploadStatus(`Uploading ${filename} (${partNumber}/${partsTotal})…`);
        await apiV1Binary(
          "PUT",
          `/v1/knowledge-bases/${encodeURIComponent(targetKb)}/upload-sessions/${encodeURIComponent(sessionId)}?part=${partNumber}`,
          new Blob([bytes.slice(startOffset, endOffset)], { type: mimeType }),
          mimeType,
        );
      }
      setUploadStatus("Completing upload…");
      const completed = await apiV1<{ job?: { id?: string } }>(
        "POST",
        `/v1/knowledge-bases/${encodeURIComponent(targetKb)}/upload-sessions/${encodeURIComponent(sessionId)}/complete`,
        {},
      );
      setUploadStatus("Indexing document…");
      let finished = false;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const jobs = await apiV1<{ jobs?: Array<Record<string, unknown>> }>(
          "GET",
          `/v1/knowledge-bases/${encodeURIComponent(targetKb)}/jobs?limit=25`,
        );
        const done = (jobs.jobs ?? []).find(
          (job) =>
            (!completed.job?.id || job.id === completed.job.id) &&
            ["done", "failed", "dead", "cancelled"].includes(String(job.status)),
        );
        if (done) {
          finished = true;
          if (String(done.status) !== "done") {
            throw new Error(`Ingestion ${String(done.status)}: ${String(done.error ?? "unknown error")}`);
          }
          break;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 400));
      }
      await refresh();
      await loadDocuments(targetKb);
      setUploadOpen(false);
      setDocText("");
      setDocTitle("");
      setUploadFile(null);
      pushToast(finished ? "Document indexed and ready to attach." : "Upload accepted. Indexing continues on the server.");
    } catch (error) {
      setUploadError(errorMessage(error));
    } finally {
      setUploading(false);
    }
  };

  if (runtimeMode === "live") {
    return (
      <>
        <div className="page-head">
          <div className="page-title-block">
            <h1 className="page-title">Knowledge</h1>
            <p className="page-subtitle">
              Shared collections of documents that agents can search. One collection can be attached to any number of
              agents.
            </p>
          </div>
          <div className="page-actions">
            <Button
              variant="secondary"
              disabled={!canManage}
              title={!canManage ? "Author access is required to create collections" : undefined}
              onClick={() => {
                setNewName("");
                setCreateError("");
                setCreateOpen(true);
              }}
            >
              New collection
            </Button>
            <Button
              variant="primary"
              disabled={!canManage || knowledgeBases.length === 0}
              title={!canManage ? "Author access is required to upload documents" : undefined}
              onClick={() => openUpload()}
            >
              Add text
            </Button>
          </div>
        </div>
        {knowledgeBases.length === 0 ? (
          <EmptyState
            icon={<BookOpen size={20} />}
            title="No knowledge collections"
            description="Create a collection, upload documents, then attach it from an agent’s Configure tab."
            action={
              <Button variant="primary" onClick={() => setCreateOpen(true)} disabled={!canManage}>
                New collection
              </Button>
            }
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Collection</th>
                  <th>Documents</th>
                  <th>Status</th>
                  <th>Last updated</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {knowledgeBases.map((collection) => (
                  <tr key={collection.id}>
                    <td>
                      <div className="agent-name-cell">
                        <span className="agent-icon" aria-hidden="true">
                          <BookOpen size={14} />
                        </span>
                        <div>
                          <div className="cell-title">{collection.name}</div>
                          <div className="cell-sub mono">{collection.id}</div>
                        </div>
                      </div>
                    </td>
                    <td>{collection.documents} documents</td>
                    <td>
                      <Badge tone={collection.status === "Ready" ? "success" : "warning"}>
                        {collection.status === "Ready" ? <CheckCircle2 size={11} /> : <Clock3 size={11} />}
                        {collection.status}
                      </Badge>
                    </td>
                    <td>{collection.updatedAt}</td>
                    <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void loadDocuments(collection.id)}
                      >
                        Documents
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!canManage}
                        onClick={() => openUpload(collection.id)}
                      >
                        Add
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {selectedKb ? (
          <section className="card card-pad" style={{ marginTop: 16 }}>
            <div className="card-head">
              <div>
                <h2 className="card-title">
                  Documents in {knowledgeBases.find((item) => item.id === selectedKb)?.name ?? "collection"}
                </h2>
                <p className="card-subtitle">Inspect ingestion status, reindex or delete documents.</p>
              </div>
              <div className="row wrap">
                <Button size="sm" variant="ghost" onClick={() => void loadDocuments(selectedKb)}>
                  Refresh
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setSelectedKb(null)}>
                  Close
                </Button>
              </div>
            </div>
            {docActionError ? (
              <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
                <AlertTriangle size={16} />
                <div>{docActionError}</div>
              </div>
            ) : null}
            {documentsError ? (
              <div className="callout callout-warning" style={{ marginBottom: 12 }}>
                <AlertTriangle size={16} />
                <div>Documents could not be loaded: {documentsError}</div>
              </div>
            ) : documentsLoading ? (
              <p className="muted" style={{ fontSize: 12.5 }}>Loading documents…</p>
            ) : documents.length === 0 ? (
              <div className="muted-box"><p className="muted" style={{ fontSize: 12.5 }}>No documents in this collection yet.</p></div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr><th>Document</th><th>Status</th><th>Chunks</th><th>Updated</th><th aria-label="Actions" /></tr>
                  </thead>
                  <tbody>
                    {documents.map((document) => {
                      const id = String(document.id ?? "");
                      const status = String(document.status ?? "unknown");
                      return (
                        <tr key={id}>
                          <td>
                            <div className="cell-title">{String(document.filename ?? document.title ?? document.name ?? id)}</div>
                            <div className="cell-sub mono">{id.slice(0, 18)}</div>
                          </td>
                          <td>
                            <Badge tone={status === "ready" || status === "indexed" ? "success" : status === "failed" || status === "quarantined" ? "danger" : "warning"}>
                              {status}
                            </Badge>
                          </td>
                          <td>{String(document.chunkCount ?? document.chunks ?? "—")}</td>
                          <td>{String(document.updatedAt ?? document.createdAt ?? "—")}</td>
                          <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!canManage || docActionBusy}
                              onClick={() => void reindexDocument(id)}
                            >
                              Reindex
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!canManage || docActionBusy}
                              onClick={() => setDeleteDocTarget(document)}
                            >
                              Delete
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        ) : null}

        <Modal
          open={createOpen}
          title="New collection"
          description="Collections group documents agents can search. You can attach it to agents from Configure."
          onClose={() => setCreateOpen(false)}
          size="sm"
          footer={
            <>
              <Button variant="secondary" onClick={() => setCreateOpen(false)} disabled={creating}>
                Cancel
              </Button>
              <Button variant="primary" onClick={() => void createCollection()} disabled={creating}>
                {creating ? "Creating…" : "Create collection"}
              </Button>
            </>
          }
        >
          {createError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>{createError}</div>
            </div>
          ) : null}
          <Field label="Collection name">
            <input
              className="text-input"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              placeholder="e.g. Renewal playbooks"
              autoFocus
            />
          </Field>
        </Modal>

        <Modal
          open={uploadOpen}
          title="Add to knowledge"
          description="Paste text/markdown or upload a document. The server chunks, embeds and indexes it asynchronously."
          onClose={() => setUploadOpen(false)}
          footer={
            <>
              <Button variant="secondary" onClick={() => setUploadOpen(false)} disabled={uploading}>
                Cancel
              </Button>
              <Button variant="primary" onClick={() => void uploadDocument()} disabled={uploading || !targetKb}>
                {uploading ? "Adding…" : "Add document"}
              </Button>
            </>
          }
        >
          {uploadError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>{uploadError}</div>
            </div>
          ) : null}
          {uploadStatus ? <p className="field-hint" role="status" style={{ marginBottom: 10 }}>{uploadStatus}</p> : null}
          <Field label="Collection">
            <select
              className="select-input"
              style={{ width: "100%" }}
              value={targetKb}
              onChange={(event) => setTargetKb(event.target.value)}
              disabled={uploading}
            >
              {knowledgeBases.map((collection) => (
                <option key={collection.id} value={collection.id}>{collection.name}</option>
              ))}
            </select>
          </Field>
          <div className="segmented" role="group" aria-label="Upload source" style={{ marginBottom: 12 }}>
            <button
              type="button"
              className={uploadMode === "text" ? "active" : ""}
              onClick={() => setUploadMode("text")}
              disabled={uploading}
            >
              Paste text
            </button>
            <button
              type="button"
              className={uploadMode === "file" ? "active" : ""}
              onClick={() => setUploadMode("file")}
              disabled={uploading}
            >
              Upload file
            </button>
          </div>
          {uploadMode === "text" ? (
            <>
              <Field label="Document title" optional>
                <input
                  className="text-input"
                  value={docTitle}
                  onChange={(event) => setDocTitle(event.target.value)}
                  placeholder="e.g. Renewal policy"
                  disabled={uploading}
                />
              </Field>
              <Field label="Text" hint="Plain text or Markdown.">
                <textarea
                  className="textarea-input"
                  value={docText}
                  onChange={(event) => setDocText(event.target.value)}
                  rows={8}
                  disabled={uploading}
                  placeholder="Paste the approved policy content…"
                />
              </Field>
            </>
          ) : (
            <Field label="File" hint="Supported types follow server configuration (PDF, DOCX, PPTX, text, markdown, HTML, CSV, JSON, images/OCR). Large files upload in 8 MB parts.">
              <input
                type="file"
                onChange={(event) => setUploadFile(event.target.files?.[0] ?? null)}
                disabled={uploading}
                aria-label="Knowledge file"
              />
            </Field>
          )}
        </Modal>

        <Modal
          open={deleteDocTarget !== null}
          title="Delete document?"
          description="Deleting removes the document and its indexed chunks from this collection. Agents referencing the collection stop seeing it."
          onClose={() => {
            if (!docActionBusy) setDeleteDocTarget(null);
          }}
          size="sm"
          footer={
            <>
              <Button variant="secondary" onClick={() => setDeleteDocTarget(null)} disabled={docActionBusy}>
                Cancel
              </Button>
              <Button variant="danger" onClick={() => void deleteDocument()} disabled={docActionBusy}>
                {docActionBusy ? "Deleting…" : "Delete document"}
              </Button>
            </>
          }
        >
          <div className="muted-box">
            <div className="cell-title">
              {String(deleteDocTarget?.filename ?? deleteDocTarget?.title ?? deleteDocTarget?.id ?? "Document")}
            </div>
            <div className="cell-sub">This action is recorded in the workspace audit log.</div>
          </div>
        </Modal>
      </>
    );
  }
  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Knowledge</h1>
          <p className="page-subtitle">
            Shared collections of documents that agents can search before answering. One collection can be attached to
            any number of agents.
          </p>
        </div>
      </div>

      {fixtureMode === "empty" ? (
        <EmptyState
          icon={<BookOpen size={20} />}
          title="No knowledge collections"
          description="Collections group documents agents can search. Create a collection, upload documents, then attach it from an agent’s Configure tab."
          action={
            <Button variant="primary" onClick={() => navigate("/agents")}>
              Open Agents
            </Button>
          }
        />
      ) : (
        <div className="stack">
          <div className="callout callout-info">
            <Info size={16} />
            <div>
              <strong>Prototype preview.</strong> Collection creation, upload and ingestion retry belong to the
              Knowledge vertical slice. Attachment to an agent is previewed in each agent’s Configure tab.
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Collection</th>
                  <th className="hide-mobile">Documents</th>
                  <th>Status</th>
                  <th className="hide-mobile">Attached to</th>
                  <th className="hide-mobile">Last updated</th>
                  <th className="hide-mobile" aria-label="Attached agents" />
                </tr>
              </thead>
              <tbody>
                {fixtureCollections.map((collection) => (
                  <tr key={collection.id}>
                    <td>
                      <div className="agent-name-cell">
                        <span className="agent-icon" aria-hidden="true">
                          <BookOpen size={14} />
                        </span>
                        <div>
                          <div className="cell-title">{collection.name}</div>
                          <div className="cell-sub">{collection.size}</div>
                        </div>
                      </div>
                    </td>
                    <td className="hide-mobile">{collection.docs} documents</td>
                    <td>
                      {collection.status === "Ready" ? (
                        <Badge tone="success">
                          <CheckCircle2 size={11} /> Ready
                        </Badge>
                      ) : (
                        <Badge tone="warning">
                          <Clock3 size={11} /> Indexing 60%
                        </Badge>
                      )}
                    </td>
                    <td className="hide-mobile">
                      {collection.usedBy.length} agent{collection.usedBy.length === 1 ? "" : "s"}
                    </td>
                    <td className="hide-mobile">{collection.updated}</td>
                    <td className="hide-mobile" style={{ textAlign: "right" }}>
                      {collection.usedBy[0] ? (
                        <Button size="sm" variant="ghost" onClick={() => navigate("/agents")}>
                          View in Agents
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}

const fixtureWorkflows = [
  {
    id: "wf_weekly_report",
    name: "Weekly campaign report",
    trigger: "Schedule · Monday 08:00",
    status: "Published" as const,
    runs: 14,
    updated: "Today, 10:43",
    note: "Paused at email draft when Google Workspace expired; see run_8492.",
    runId: "run_8492",
  },
  {
    id: "wf_billing_escalation",
    name: "Billing escalation routing",
    trigger: "Webhook · support.ticket.created",
    status: "Published" as const,
    runs: 132,
    updated: "Today, 09:18",
    note: "Routes billing disputes to a human queue; no external writes.",
    runId: "run_8488",
  },
  {
    id: "wf_renewal_outreach",
    name: "Renewal outreach sequence",
    trigger: "Manual",
    status: "Draft" as const,
    runs: 0,
    updated: "15 Dec, 16:02",
    note: "Needs a pending approval step before publishing.",
    runId: null,
  },
];

interface LiveWorkflowRow {
  id: string;
  name: string;
  status: string;
  revision: number;
  updatedAt: string;
}

const workflowTemplate = `{
  "schemaVersion": "1.0",
  "id": "new-workflow",
  "title": "New workflow",
  "entry": "start",
  "steps": [
    { "id": "start", "kind": "complete", "result": { "ok": true } }
  ],
  "edges": []
}`;

export function WorkflowsScreen() {
  const { fixtureMode, navigate, runtimeMode, permissions, pushToast } = useConsole();
  const [workflows, setWorkflows] = useState<LiveWorkflowRow[]>([]);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [loading, setLoading] = useState(runtimeMode === "live");
  const [newOpen, setNewOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [definitionText, setDefinitionText] = useState(workflowTemplate);
  const [formError, setFormError] = useState("");
  const [creating, setCreating] = useState(false);
  const [publishingId, setPublishingId] = useState<string | null>(null);
  const canManage = runtimeMode === "fixture" ? true : permissions.author;

  const loadWorkflows = async () => {
    const payload = await apiV1<{ workflows?: Array<Record<string, unknown>> }>("GET", "/v1/workflows");
    setWorkflows(
      (payload.workflows ?? []).map((entry) => {
        const object = entry as Record<string, unknown>;
        const publishedRevision = Number(object.publishedRevision ?? 0);
        const explicitStatus = typeof object.status === "string" ? object.status : "";
        return {
          id: String(object.id ?? ""),
          name: String(object.name ?? "Workflow"),
          status: publishedRevision > 0 || explicitStatus === "published" ? "published" : "draft",
          revision: Number(object.latestRevision ?? object.revision ?? 1),
          updatedAt: String(object.updatedAt ?? ""),
        };
      }),
    );
  };

  useEffect(() => {
    if (runtimeMode !== "live") return;
    let cancelled = false;
    void apiV1<{ workflows?: Array<Record<string, unknown>> }>("GET", "/v1/workflows")
      .then((payload) => {
        if (cancelled) return;
        setWorkflows(
          (payload.workflows ?? []).map((entry) => {
            const object = entry as Record<string, unknown>;
            const publishedRevision = Number(object.publishedRevision ?? 0);
            const explicitStatus = typeof object.status === "string" ? object.status : "";
            return {
              id: String(object.id ?? ""),
              name: String(object.name ?? "Workflow"),
              status: publishedRevision > 0 || explicitStatus === "published" ? "published" : "draft",
              revision: Number(object.latestRevision ?? object.revision ?? 1),
              updatedAt: String(object.updatedAt ?? ""),
            };
          }),
        );
        setLoading(false);
      })
      .catch((error) => {
        if (cancelled) return;
        setLiveError(errorMessage(error));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runtimeMode]);

  const createWorkflow = async () => {
    if (creating) return;
    const name = newName.trim();
    if (!name) {
      setFormError("Enter a workflow name.");
      return;
    }
    let definition: unknown;
    try {
      definition = JSON.parse(definitionText);
    } catch {
      setFormError("Definition must be valid JSON.");
      return;
    }
    setCreating(true);
    setFormError("");
    try {
      await apiV1("POST", "/v1/workflows", { name, definition });
      await loadWorkflows();
      setNewOpen(false);
      setNewName("");
      pushToast(`Workflow “${name}” created as a draft.`);
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setCreating(false);
    }
  };

  const publishWorkflow = async (workflow: LiveWorkflowRow) => {
    if (publishingId) return;
    setPublishingId(workflow.id);
    try {
      await apiV1("POST", `/v1/workflows/${encodeURIComponent(workflow.id)}/publish`, {
        expectedRevision: workflow.revision,
      });
      await loadWorkflows();
      pushToast(`Workflow “${workflow.name}” published.`);
    } catch (error) {
      pushToast(errorMessage(error), "danger");
    } finally {
      setPublishingId(null);
    }
  };

  if (runtimeMode === "live") {
    return (
      <>
        <div className="page-head">
          <div className="page-title-block">
            <h1 className="page-title">Workflows</h1>
            <p className="page-subtitle">
              Multi-step processes that coordinate agents, approvals and human inputs. Pending inputs stay visible in
              Approvals.
            </p>
          </div>
          <div className="page-actions">
            <Button variant="secondary" onClick={() => navigate("/approvals")}>Open Approvals</Button>
            <Button
              variant="primary"
              disabled={!canManage}
              title={!canManage ? "Author access is required to create workflows" : undefined}
              onClick={() => {
                setNewName("");
                setDefinitionText(workflowTemplate);
                setFormError("");
                setNewOpen(true);
              }}
            >
              New workflow
            </Button>
          </div>
        </div>
        {liveError ? (
          <div className="callout callout-warning" style={{ marginBottom: 14 }}>
            <Info size={16} />
            <div>Workflows could not be loaded: {liveError}</div>
          </div>
        ) : null}
        {loading ? (
          <div className="empty-state" role="status"><h3>Loading workflows…</h3></div>
        ) : workflows.length === 0 ? (
          <EmptyState
            icon={<Workflow size={20} />}
            title="No workflows yet"
            description="Create and publish workflow definitions through the API or SDK. Pending approvals appear in Approvals."
            action={
              <Button variant="secondary" onClick={() => navigate("/developers/documentation")}>
                Read API documentation
              </Button>
            }
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Workflow</th><th>Status</th><th>Revision</th><th>Updated</th><th aria-label="Actions" /></tr>
              </thead>
              <tbody>
                {workflows.map((workflow) => (
                  <tr key={workflow.id}>
                    <td>
                      <div className="cell-title">{workflow.name}</div>
                      <div className="cell-sub mono">{workflow.id}</div>
                    </td>
                    <td><Badge tone={workflow.status === "published" ? "success" : "warning"}>{workflow.status}</Badge></td>
                    <td>{workflow.revision || "—"}</td>
                    <td>{workflow.updatedAt || "—"}</td>
                    <td style={{ textAlign: "right" }}>
                      {workflow.status !== "published" ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={!canManage || publishingId === workflow.id}
                          onClick={() => void publishWorkflow(workflow)}
                        >
                          {publishingId === workflow.id ? "Publishing…" : "Publish"}
                        </Button>
                      ) : (
                        <span className="faint" style={{ fontSize: 12 }}>Published</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Modal
          open={newOpen}
          title="New workflow"
          description="Author the workflow definition as JSON. Validate and publish explicitly; raw configuration stays in this advanced editor."
          onClose={() => setNewOpen(false)}
          size="lg"
          footer={
            <>
              <Button variant="secondary" onClick={() => setNewOpen(false)} disabled={creating}>Cancel</Button>
              <Button variant="primary" onClick={() => void createWorkflow()} disabled={creating}>
                {creating ? "Creating…" : "Create draft"}
              </Button>
            </>
          }
        >
          {formError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>{formError}</div>
            </div>
          ) : null}
          <Field label="Name">
            <input
              className="text-input"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              placeholder="e.g. Weekly campaign report"
              autoFocus
            />
          </Field>
          <Field label="Definition (JSON)" hint="The server validates steps, edges and timeout branches before saving/publishing.">
            <textarea
              className="textarea-input"
              style={{ minHeight: 260, fontFamily: "var(--font-mono)", fontSize: 12 }}
              value={definitionText}
              onChange={(event) => setDefinitionText(event.target.value)}
              spellCheck={false}
            />
          </Field>
        </Modal>
      </>
    );
  }

  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Workflows</h1>
          <p className="page-subtitle">
            Multi-step processes that coordinate agents, approvals and human inputs. Pending inputs stay visible in
            Approvals.
          </p>
        </div>
        <div className="page-actions">
          <Button variant="secondary" onClick={() => navigate("/approvals")}>Open Approvals</Button>
        </div>
      </div>

      {fixtureMode === "empty" ? (
        <EmptyState
          icon={<Workflow size={20} />}
          title="No workflows yet"
          description="Create a workflow to connect an agent to a trigger, approval step and outcome. Raw definitions stay in an advanced editor."
          action={
            <Button variant="secondary" onClick={() => navigate("/agents")}>
              Start from an agent
            </Button>
          }
        />
      ) : (
        <div className="stack">
          <div className="callout callout-info">
            <Info size={16} />
            <div>
              <strong>Prototype preview.</strong> Definition editing, trigger setup, waits and reconciliation belong to
              the Workflows vertical slice. Pending decisions already live in Approvals.
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Workflow</th>
                  <th className="hide-mobile">Trigger</th>
                  <th>Status</th>
                  <th className="hide-mobile">Runs</th>
                  <th className="hide-mobile">Updated</th>
                  <th className="hide-mobile" aria-label="Latest run" />
                </tr>
              </thead>
              <tbody>
                {fixtureWorkflows.map((workflow) => (
                  <tr key={workflow.id}>
                    <td>
                      <div className="cell-title">{workflow.name}</div>
                      <div className="cell-sub">{workflow.note}</div>
                    </td>
                    <td className="hide-mobile">{workflow.trigger}</td>
                    <td>
                      <Badge tone={workflow.status === "Published" ? "success" : "warning"}>{workflow.status}</Badge>
                    </td>
                    <td className="hide-mobile">{workflow.runs}</td>
                    <td className="hide-mobile">{workflow.updated}</td>
                    <td className="hide-mobile" style={{ textAlign: "right" }}>
                      {workflow.runId ? (
                        <Button size="sm" variant="ghost" onClick={() => navigate(`/activity/${workflow.runId}`)}>
                          View run
                        </Button>
                      ) : (
                        <span className="faint">No runs</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}

const fixtureSuites = [
  {
    id: "suite_campaign_smoke",
    name: "Campaign planning smoke",
    tests: 6,
    result: "6 / 6 passed",
    passed: true,
    age: "12 min ago",
    target: "Campaign Strategist · Live v4",
    agentId: "ag_campaign_strategist",
  },
  {
    id: "suite_support_routing",
    name: "Support triage routing",
    tests: 8,
    result: "8 / 8 passed",
    passed: true,
    age: "2 hrs ago",
    target: "Support Triage · Live v7",
    agentId: "ag_support_triage",
  },
  {
    id: "suite_proposal_quality",
    name: "Proposal copy quality",
    tests: 5,
    result: "2 / 5 passed · stale",
    passed: false,
    age: "3 days ago",
    target: "Proposal Drafter · Draft v2",
    agentId: "ag_proposal_drafter",
  },
];

export function EvaluationsScreen() {
  const { fixtureMode, navigate, role, runtimeMode } = useConsole();
  const [counts, setCounts] = useState<{ suites: number; datasets: number; graders: number; runs: number } | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);

  useEffect(() => {
    if (runtimeMode !== "live") return;
    let cancelled = false;
    void Promise.allSettled([
      apiV1<{ resources?: unknown[] }>("GET", "/v1/evaluations/suites"),
      apiV1<{ resources?: unknown[] }>("GET", "/v1/evaluations/datasets"),
      apiV1<{ resources?: unknown[] }>("GET", "/v1/evaluations/graders"),
      apiV1<{ runs?: unknown[] }>("GET", "/v1/evaluations/runs?limit=20"),
    ]).then(([suites, datasets, graders, runs]) => {
      if (cancelled) return;
      setCounts({
        suites: suites.status === "fulfilled" ? suites.value.resources?.length ?? 0 : 0,
        datasets: datasets.status === "fulfilled" ? datasets.value.resources?.length ?? 0 : 0,
        graders: graders.status === "fulfilled" ? graders.value.resources?.length ?? 0 : 0,
        runs: runs.status === "fulfilled" ? runs.value.runs?.length ?? 0 : 0,
      });
      const failed = [suites, datasets, graders, runs].find((entry) => entry.status === "rejected");
      if (failed && failed.status === "rejected") setLiveError(errorMessage(failed.reason));
    });
    return () => {
      cancelled = true;
    };
  }, [runtimeMode]);

  if (runtimeMode === "live") {
    return (
      <>
        <div className="page-head">
          <div className="page-title-block">
            <h1 className="page-title">Evaluations</h1>
            <p className="page-subtitle">
              Suites and evidence that qualify an agent version before it is deployed. Evidence stays linked to the exact
              version it tested.
            </p>
          </div>
        </div>
        {liveError ? (
          <div className="callout callout-warning" style={{ marginBottom: 14 }}>
            <Info size={16} />
            <div>Evaluation data could not be fully loaded: {liveError}</div>
          </div>
        ) : null}
        {!counts ? (
          <div className="empty-state" role="status"><h3>Loading evaluations…</h3></div>
        ) : counts.suites + counts.datasets + counts.graders + counts.runs === 0 ? (
          <EmptyState
            icon={<FlaskConical size={20} />}
            title="No evaluation suites yet"
            description="Create suites, datasets and graders through the API or SDK. Results appear as release evidence before deployment."
            action={
              <Button variant="secondary" onClick={() => navigate("/developers/documentation")}>
                Read API documentation
              </Button>
            }
          />
        ) : (
          <div className="stat-row">
            <div className="stat-card"><div className="stat-label">Suites</div><div className="stat-value">{counts.suites}</div></div>
            <div className="stat-card"><div className="stat-label">Datasets</div><div className="stat-value">{counts.datasets}</div></div>
            <div className="stat-card"><div className="stat-label">Graders</div><div className="stat-value">{counts.graders}</div></div>
          </div>
        )}
      </>
    );
  }

  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Evaluations</h1>
          <p className="page-subtitle">
            Suites and evidence that qualify an agent version before it is deployed. Evidence stays linked to the exact
            version it tested.
          </p>
        </div>
      </div>

      {fixtureMode === "empty" ? (
        <EmptyState
          icon={<FlaskConical size={20} />}
          title="No evaluation suites yet"
          description="Suites define test cases and graders for an agent. Results appear as release evidence before deployment."
          action={
            <Button variant="secondary" onClick={() => navigate("/agents")}>Open Agents</Button>
          }
        />
      ) : (
        <div className="stack">
          <div className="callout callout-info">
            <Info size={16} />
            <div>
              <strong>Prototype preview.</strong> Suite editing, datasets, graders and comparisons belong to the
              Evaluations vertical slice. Review and deployment evidence is previewed on each agent’s Versions tab.
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Suite</th>
                  <th>Latest result</th>
                  <th className="hide-mobile">Qualifies</th>
                  <th className="hide-mobile">Last run</th>
                  <th className="hide-mobile" aria-label="Open agent" />
                </tr>
              </thead>
              <tbody>
                {fixtureSuites.map((suite) => (
                  <tr key={suite.id}>
                    <td>
                      <div className="cell-title">{suite.name}</div>
                      <div className="cell-sub">{suite.tests} test cases</div>
                    </td>
                    <td><Badge tone={suite.passed ? "success" : "warning"}>{suite.result}</Badge></td>
                    <td className="hide-mobile">{suite.target}</td>
                    <td className="hide-mobile">{suite.age}</td>
                    <td className="hide-mobile" style={{ textAlign: "right" }}>
                      <Button size="sm" variant="ghost" onClick={() => navigate(`/agents/${suite.agentId}/versions`)}>
                        Open versions
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {role === "member" ? (
            <p className="field-hint">Members can view evidence; running evaluations and editing suites require builder access.</p>
          ) : null}
        </div>
      )}
    </>
  );
}

export function UsageScreen() {
  const { fixtureMode, navigate, runtimeMode } = useConsole();
  const [cost, setCost] = useState<{ count: number; total: number | null } | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);

  useEffect(() => {
    if (runtimeMode !== "live") return;
    let cancelled = false;
    void apiV1<{ records?: Array<Record<string, unknown>> }>("GET", "/v1/usage-costs?limit=100")
      .then((payload) => {
        if (cancelled) return;
        const records = payload.records ?? [];
        let total = 0;
        let hasNumeric = false;
        for (const record of records) {
          const value = record.costUsd ?? record.cost_usd ?? record.totalCostUsd ?? record.amountUsd;
          if (typeof value === "number" && Number.isFinite(value)) {
            total += value;
            hasNumeric = true;
          }
        }
        setCost({ count: records.length, total: hasNumeric ? total : null });
      })
      .catch((error) => {
        if (!cancelled) setLiveError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [runtimeMode]);

  if (runtimeMode === "live") {
    return (
      <>
        <div className="page-head">
          <div className="page-title-block">
            <h1 className="page-title">Usage</h1>
            <p className="page-subtitle">
              Period totals, budgets and available cost data for this workspace. Units, time window and missing data are
              always labelled.
            </p>
          </div>
        </div>
        {liveError ? (
          <div className="callout callout-warning" style={{ marginBottom: 14 }}>
            <Info size={16} />
            <div>Usage data could not be loaded: {liveError}</div>
          </div>
        ) : null}
        {!cost ? (
          <div className="empty-state" role="status"><h3>Loading usage…</h3></div>
        ) : cost.count === 0 ? (
          <EmptyState
            icon={<BarChart3 size={20} />}
            title="No usage data yet"
            description="Usage appears after runs record model or tool cost data. Missing cost data is shown as unavailable, never as zero."
            action={<Button variant="secondary" onClick={() => navigate("/agents")}>Open Agents</Button>}
          />
        ) : (
          <div className="stat-row">
            <div className="stat-card">
              <div className="stat-label">Cost records</div>
              <div className="stat-value">{cost.count}</div>
              <div className="stat-sub">Latest reported records</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Reported cost</div>
              <div className="stat-value">{cost.total === null ? "Unavailable" : `$${cost.total.toFixed(2)}`}</div>
              <div className="stat-sub">Source: usage cost records · missing data not counted as zero</div>
            </div>
          </div>
        )}
      </>
    );
  }

  return (
    <>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">Usage</h1>
          <p className="page-subtitle">
            Period totals, budgets and available cost data for this workspace. Units, time window and missing data are
            always labelled.
          </p>
        </div>
      </div>

      {fixtureMode === "empty" ? (
        <EmptyState
          icon={<BarChart3 size={20} />}
          title="No usage yet"
          description="Usage appears after agents handle their first live conversations. Missing cost data shows as unavailable, never as zero."
          action={<Button variant="secondary" onClick={() => navigate("/agents")}>Open Agents</Button>}
        />
      ) : (
        <div className="stack">
          <div className="callout callout-warning">
            <Info size={16} />
            <div>
              <strong>Prototype fixture.</strong> Numbers below are illustrative for layout review. Production usage
              labels period, unit, source and missing data explicitly.
            </div>
          </div>

          <div className="stat-row">
            <div className="stat-card">
              <div className="stat-label">Conversations · last 7 days</div>
              <div className="stat-value">1,284</div>
              <div className="stat-sub">Source: run records · UTC</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Median run latency</div>
              <div className="stat-value">1.2s</div>
              <div className="stat-sub">Live versions only · 7-day window</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Estimated model cost</div>
              <div className="stat-value">$18.40</div>
              <div className="stat-sub">4 of 5 agents report cost data · 2 agents show no cost source</div>
            </div>
          </div>

          <section className="card card-pad">
            <div className="card-head">
              <div>
                <h2 className="card-title">Budgets</h2>
                <p className="card-subtitle">Monthly limits by project. Spend alert thresholds notify owners only.</p>
              </div>
              <Badge tone="neutral">December 2026</Badge>
            </div>
            <div className="stack" style={{ gap: 14 }}>
              {[
                { name: "Growth", limit: 240, used: 86, period: "Monthly model budget" },
                { name: "Support", limit: 100, used: 12, period: "Monthly model budget" },
                { name: "Ungrouped", limit: 0, used: 0, period: "No budget set" },
              ].map((budget) => {
                const pct = budget.limit > 0 ? Math.round((budget.used / budget.limit) * 100) : 0;
                return (
                  <div key={budget.name} className="muted-box">
                    <div className="row-between" style={{ marginBottom: 7 }}>
                      <span className="cell-title">{budget.name}</span>
                      <span className="mono" style={{ fontSize: 12, color: "var(--muted)" }}>
                        {budget.limit > 0 ? `$${budget.used} / $${budget.limit} · ${pct}%` : "Not set"}
                      </span>
                    </div>
                    <div
                      style={{ height: 8, borderRadius: 999, background: "var(--surface-3)", overflow: "hidden" }}
                      role="img"
                      aria-label={budget.limit > 0 ? `${budget.name} budget ${pct}% used` : `${budget.name} budget not set`}
                    >
                      {budget.limit > 0 ? (
                        <div
                          style={{
                            width: `${Math.min(pct, 100)}%`,
                            height: "100%",
                            background: pct >= 90 ? "var(--danger)" : "var(--accent)",
                          }}
                        />
                      ) : null}
                    </div>
                    <div className="cell-sub" style={{ marginTop: 6 }}>{budget.period}</div>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}
    </>
  );
}
