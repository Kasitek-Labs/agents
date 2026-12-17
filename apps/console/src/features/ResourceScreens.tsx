import { useEffect, useState } from "react";
import { AlertTriangle, BookOpen, BarChart3, CheckCircle2, Clock3, FlaskConical, Info, Server, ShieldCheck, Workflow } from "lucide-react";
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
  const [aclTarget, setAclTarget] = useState<Record<string, unknown> | null>(null);
  const [aclText, setAclText] = useState("{}");
  const [aclError, setAclError] = useState<string | null>(null);
  const [aclBusy, setAclBusy] = useState(false);
  const [retentionTarget, setRetentionTarget] = useState<Record<string, unknown> | null>(null);
  const [retentionDate, setRetentionDate] = useState("");
  const [retentionError, setRetentionError] = useState<string | null>(null);
  const [retentionBusy, setRetentionBusy] = useState(false);
  const [downloadStatus, setDownloadStatus] = useState<string | null>(null);
  const [chunksTarget, setChunksTarget] = useState<{ name: string; payload: unknown } | null>(null);
  const [chunksError, setChunksError] = useState<string | null>(null);
  const [jobsOpen, setJobsOpen] = useState(false);
  const [jobs, setJobs] = useState<Array<Record<string, unknown>>>([]);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [jobsBusy, setJobsBusy] = useState<string | null>(null);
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

  const saveDocumentAcl = async () => {
    if (!selectedKb || !aclTarget || aclBusy) return;
    const documentId = String(aclTarget.id ?? "");
    let parsed: unknown;
    try {
      parsed = JSON.parse(aclText || "{}");
    } catch {
      setAclError("ACL must be valid JSON.");
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setAclError("ACL must be a JSON object.");
      return;
    }
    setAclBusy(true);
    setAclError(null);
    try {
      await apiV1(
        "PATCH",
        `/v1/knowledge-bases/${encodeURIComponent(selectedKb)}/documents/${encodeURIComponent(documentId)}/acl`,
        { acl: parsed },
      );
      setAclTarget(null);
      await loadDocuments(selectedKb);
      pushToast("Document ACL saved. Retrieval and download honor the new access list.");
    } catch (error) {
      setAclError(errorMessage(error));
    } finally {
      setAclBusy(false);
    }
  };

  const saveDocumentRetention = async (expiresAt: string | null) => {
    if (!selectedKb || !retentionTarget || retentionBusy) return;
    const documentId = String(retentionTarget.id ?? "");
    setRetentionBusy(true);
    setRetentionError(null);
    try {
      await apiV1(
        "PATCH",
        `/v1/knowledge-bases/${encodeURIComponent(selectedKb)}/documents/${encodeURIComponent(documentId)}/retention`,
        { expiresAt },
      );
      setRetentionTarget(null);
      await loadDocuments(selectedKb);
      await refresh();
      pushToast(expiresAt ? "Document retention expiry saved." : "Document retention expiry cleared.");
    } catch (error) {
      setRetentionError(errorMessage(error));
    } finally {
      setRetentionBusy(false);
    }
  };

  const downloadDocument = async (documentId: string) => {
    if (!selectedKb) return;
    setDownloadStatus("Checking access…");
    try {
      const access = await apiV1<{ accessible?: boolean; grant?: string; reason?: string }>(
        "GET",
        `/v1/knowledge/citations/access?documentId=${encodeURIComponent(documentId)}`,
      );
      if (!access.accessible) {
        setDownloadStatus(
          access.reason === "expired"
            ? "This document has expired and can no longer be downloaded."
            : "You do not have access to download this document.",
        );
        return;
      }
      const url = `/ui/api/v1/knowledge-bases/${encodeURIComponent(selectedKb)}/documents/${encodeURIComponent(documentId)}/download?grant=${encodeURIComponent(access.grant ?? "")}`;
      setDownloadStatus("Opening download…");
      const anchor = window.document.createElement("a");
      anchor.href = url;
      anchor.download = "";
      anchor.rel = "noopener";
      anchor.target = "_blank";
      window.document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } catch (error) {
      setDownloadStatus(errorMessage(error));
    }
  };

  const openChunks = async (document: Record<string, unknown>) => {
    if (!selectedKb) return;
    const id = String(document.id ?? "");
    setChunksTarget({ name: String(document.filename ?? document.title ?? id), payload: null });
    setChunksError(null);
    try {
      const payload = await apiV1<unknown>(
        "GET",
        `/v1/knowledge-bases/${encodeURIComponent(selectedKb)}/documents/${encodeURIComponent(id)}/chunks?limit=50`,
      );
      setChunksTarget({ name: String(document.filename ?? document.title ?? id), payload });
    } catch (error) {
      setChunksError(errorMessage(error));
    }
  };

  const loadJobs = async () => {
    if (!selectedKb) return;
    setJobsLoading(true);
    setJobsError(null);
    try {
      const payload = await apiV1<{ jobs?: Array<Record<string, unknown>> }>(
        "GET",
        `/v1/knowledge-bases/${encodeURIComponent(selectedKb)}/jobs?limit=25`,
      );
      setJobs(payload.jobs ?? []);
    } catch (error) {
      setJobsError(errorMessage(error));
    } finally {
      setJobsLoading(false);
    }
  };

  const openJobs = () => {
    setJobsOpen(true);
    void loadJobs();
  };

  const cancelJob = async (jobId: string) => {
    if (!selectedKb || jobsBusy) return;
    setJobsBusy(jobId);
    setJobsError(null);
    try {
      await apiV1("POST", `/v1/knowledge-bases/${encodeURIComponent(selectedKb)}/jobs/${encodeURIComponent(jobId)}/cancel`, {});
      pushToast("Ingestion job cancelled.");
      await loadJobs();
      await refresh();
    } catch (error) {
      setJobsError(errorMessage(error));
    } finally {
      setJobsBusy(null);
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
                <Button size="sm" variant="secondary" onClick={openJobs}>
                  Jobs
                </Button>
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
            {downloadStatus ? (
              <p className="field-hint" role="status" style={{ marginBottom: 10 }}>{downloadStatus}</p>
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
                    <tr><th>Document</th><th>Status</th><th>Chunks</th><th>Retention</th><th>Updated</th><th aria-label="Actions" /></tr>
                  </thead>
                  <tbody>
                    {documents.map((document) => {
                      const id = String(document.id ?? "");
                      const status = String(document.status ?? "unknown");
                      const expiresAt = typeof document.expires_at === "string" ? document.expires_at : null;
                      const expired = Boolean(expiresAt && new Date(expiresAt).getTime() <= Date.now());
                      const acl = (document.acl ?? {}) as Record<string, unknown>;
                      const aclSummary =
                        acl.public === true || Object.keys(acl).length === 0
                          ? "Public"
                          : [
                              Array.isArray(acl.principals) && acl.principals.length > 0
                                ? `${acl.principals.length} principal(s)`
                                : "",
                              Array.isArray(acl.grants) && acl.grants.length > 0
                                ? `${acl.grants.length} grant(s)`
                                : "",
                            ]
                              .filter(Boolean)
                              .join(" · ") || "Restricted";
                      return (
                        <tr key={id}>
                          <td>
                            <div className="cell-title">{String(document.filename ?? document.title ?? document.name ?? id)}</div>
                            <div className="cell-sub mono">{id.slice(0, 18)} · {aclSummary}</div>
                          </td>
                          <td>
                            <Badge tone={status === "ready" || status === "indexed" ? "success" : status === "failed" || status === "error" || status === "quarantined" ? "danger" : "warning"}>
                              {status}
                            </Badge>
                          </td>
                          <td>{String(document.chunkCount ?? document.chunks ?? "—")}</td>
                          <td>
                            {expired ? (
                              <Badge tone="danger">Expired</Badge>
                            ) : expiresAt ? (
                              <span className="cell-sub">{new Date(expiresAt).toLocaleDateString()}</span>
                            ) : (
                              <span className="cell-sub">No expiry</span>
                            )}
                          </td>
                          <td>{String(document.updatedAt ?? document.createdAt ?? "—")}</td>
                          <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={expired}
                              onClick={() => void downloadDocument(id)}
                            >
                              Download
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => void openChunks(document)}
                            >
                              Chunks
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!canManage || docActionBusy}
                              onClick={() => {
                                setRetentionTarget(document);
                                setRetentionDate(expiresAt ? new Date(expiresAt).toISOString().slice(0, 10) : "");
                                setRetentionError(null);
                              }}
                            >
                              Expiry
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!canManage || docActionBusy}
                              onClick={() => {
                                setAclTarget(document);
                                setAclText(JSON.stringify(document.acl ?? {}, null, 2));
                                setAclError(null);
                              }}
                            >
                              ACL
                            </Button>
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
          open={aclTarget !== null}
          title="Document access control (ACL)"
          description="Controls which principals and grants can retrieve or download this document. Empty object or public: true makes it accessible to authorized workspace readers."
          onClose={() => {
            if (!aclBusy) setAclTarget(null);
          }}
          size="lg"
          footer={
            <>
              <Button variant="secondary" onClick={() => setAclTarget(null)} disabled={aclBusy}>Cancel</Button>
              <Button variant="primary" onClick={() => void saveDocumentAcl()} disabled={aclBusy}>
                {aclBusy ? "Saving…" : "Save ACL"}
              </Button>
            </>
          }
        >
          {aclError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>{aclError}</div>
            </div>
          ) : null}
          <div className="callout callout-info" style={{ marginBottom: 12 }}>
            <Info size={16} />
            <div>
              Shape: <span className="mono">{`{ "public": true }`}</span>,{" "}
              <span className="mono">{`{ "principals": ["principal-id"] }`}</span>, or{" "}
              <span className="mono">{`{ "grants": ["agents:invoke"] }`}</span>. Explicit principals/grants with public
              false restrict access to matching callers.
            </div>
          </div>
          <Field label="ACL (JSON object)">
            <textarea
              className="textarea-input"
              style={{ minHeight: 200, fontFamily: "var(--font-mono)", fontSize: 12 }}
              value={aclText}
              onChange={(event) => setAclText(event.target.value)}
              spellCheck={false}
              disabled={aclBusy}
            />
          </Field>
        </Modal>

        <Modal
          open={retentionTarget !== null}
          title="Document retention"
          description="Expired documents are no longer retrieved, cited or downloaded. The document record stays visible in API listings with includeExpired=true."
          onClose={() => {
            if (!retentionBusy) setRetentionTarget(null);
          }}
          size="sm"
          footer={
            <>
              <Button variant="secondary" onClick={() => setRetentionTarget(null)} disabled={retentionBusy}>Cancel</Button>
              {typeof retentionTarget?.expires_at === "string" ? (
                <Button variant="ghost" onClick={() => void saveDocumentRetention(null)} disabled={retentionBusy}>
                  Clear expiry
                </Button>
              ) : null}
              <Button
                variant="primary"
                disabled={retentionBusy || !retentionDate}
                onClick={() => {
                  if (!retentionDate) {
                    setRetentionError("Choose an expiry date first.");
                    return;
                  }
                  void saveDocumentRetention(new Date(`${retentionDate}T23:59:59`).toISOString());
                }}
              >
                {retentionBusy ? "Saving…" : "Set expiry"}
              </Button>
            </>
          }
        >
          {retentionError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>{retentionError}</div>
            </div>
          ) : null}
          <div className="muted-box" style={{ marginBottom: 12 }}>
            <div className="cell-title">
              {String(retentionTarget?.filename ?? retentionTarget?.title ?? retentionTarget?.id ?? "Document")}
            </div>
            <div className="cell-sub">
              {typeof retentionTarget?.expires_at === "string"
                ? `Current expiry: ${new Date(retentionTarget.expires_at).toLocaleDateString()}`
                : "No expiry currently set."}
            </div>
          </div>
          <Field label="Expires at end of day" hint="Document becomes unavailable after 23:59:59 on this date.">
            <input
              className="text-input"
              type="date"
              value={retentionDate}
              onChange={(event) => {
                setRetentionDate(event.target.value);
                if (retentionError) setRetentionError(null);
              }}
              disabled={retentionBusy}
            />
          </Field>
        </Modal>

        <Modal
          open={chunksTarget !== null}
          title={chunksTarget ? `Chunks · ${chunksTarget.name}` : "Document chunks"}
          description="Indexed chunk text returned by the knowledge service. Chunks honor document ACL and retention checks."
          onClose={() => {
            setChunksTarget(null);
            setChunksError(null);
          }}
          size="lg"
          footer={<Button variant="secondary" onClick={() => setChunksTarget(null)}>Close</Button>}
        >
          {chunksError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>{chunksError}</div>
            </div>
          ) : chunksTarget?.payload === null ? (
            <p className="muted" role="status">Loading chunks…</p>
          ) : (
            <pre className="code-block" style={{ marginTop: 0 }}>{JSON.stringify(chunksTarget?.payload ?? {}, null, 2)}</pre>
          )}
        </Modal>

        <Modal
          open={jobsOpen}
          title="Ingestion and embedding jobs"
          description="Recent knowledge jobs for this collection. Cancel queued/running jobs explicitly; completed jobs cannot be cancelled."
          onClose={() => {
            if (!jobsBusy) setJobsOpen(false);
          }}
          size="lg"
          footer={
            <>
              <Button variant="secondary" onClick={() => setJobsOpen(false)} disabled={Boolean(jobsBusy)}>Close</Button>
              <Button variant="ghost" onClick={() => void loadJobs()} disabled={jobsLoading || Boolean(jobsBusy)}>Refresh</Button>
            </>
          }
        >
          {jobsError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>{jobsError}</div>
            </div>
          ) : null}
          {jobsLoading && jobs.length === 0 ? (
            <p className="muted" role="status">Loading jobs…</p>
          ) : jobs.length === 0 ? (
            <div className="muted-box"><p className="muted" style={{ fontSize: 12.5 }}>No knowledge jobs recorded for this collection.</p></div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Job</th><th>Type</th><th>Status</th><th>Progress</th><th aria-label="Cancel" /></tr></thead>
                <tbody>
                  {jobs.map((job) => {
                    const id = String(job.id ?? "");
                    const status = String(job.status ?? "queued");
                    const cancellable = ["queued", "running", "pending"].includes(status);
                    return (
                      <tr key={id}>
                        <td className="mono">{id.slice(0, 18)}</td>
                        <td>{String(job.type ?? "ingest")}</td>
                        <td>
                          <Badge tone={status === "done" ? "success" : status === "failed" || status === "dead" ? "danger" : status === "cancelled" ? "neutral" : "warning"}>
                            {status}
                          </Badge>
                        </td>
                        <td>{String(job.progress ?? 0)}% {job.error ? `· ${String(job.error)}` : ""}</td>
                        <td style={{ textAlign: "right" }}>
                          {cancellable ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!canManage || jobsBusy === id}
                              onClick={() => void cancelJob(id)}
                            >
                              {jobsBusy === id ? "Cancelling…" : "Cancel"}
                            </Button>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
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
  const [section, setSection] = useState<"definitions" | "triggers" | "runs">("definitions");
  const [triggers, setTriggers] = useState<Array<Record<string, unknown>>>([]);
  const [runs, setRuns] = useState<Array<Record<string, unknown>>>([]);
  const [sectionLoading, setSectionLoading] = useState(false);
  const [simulatingId, setSimulatingId] = useState<string | null>(null);
  const [simulationResult, setSimulationResult] = useState<{ name: string; payload: unknown } | null>(null);
  const [editWorkflow, setEditWorkflow] = useState<LiveWorkflowRow | null>(null);
  const [editText, setEditText] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [editInfo, setEditInfo] = useState<string | null>(null);
  const [editBusy, setEditBusy] = useState<string | null>(null);
  const [selectedRun, setSelectedRun] = useState<{ id: string; payload: unknown } | null>(null);
  const [runDetailError, setRunDetailError] = useState<string | null>(null);
  const [triggerOpen, setTriggerOpen] = useState(false);
  const [triggerName, setTriggerName] = useState("");
  const [triggerWorkflowId, setTriggerWorkflowId] = useState("");
  const [triggerDeploymentId, setTriggerDeploymentId] = useState("");
  const [triggerPrincipalId, setTriggerPrincipalId] = useState("");
  const [triggerKind, setTriggerKind] = useState<"schedule" | "event">("event");
  const [triggerConfigText, setTriggerConfigText] = useState('{\n  "eventName": "my.event"\n}');
  const [triggerRevision, setTriggerRevision] = useState("");
  const [triggerError, setTriggerError] = useState<string | null>(null);
  const [triggerSaving, setTriggerSaving] = useState(false);
  const [managedTrigger, setManagedTrigger] = useState<{ id: string; name: string; detail: unknown } | null>(null);
  const [triggerActionError, setTriggerActionError] = useState<string | null>(null);
  const [triggerBusy, setTriggerBusy] = useState<string | null>(null);
  const [activateVersion, setActivateVersion] = useState("1");
  const [stopCondition, setStopCondition] = useState("manual_stop");
  const [tickNow, setTickNow] = useState("");
  const [tickBusy, setTickBusy] = useState(false);
  const [tickResult, setTickResult] = useState<unknown>(null);
  const canManage = runtimeMode === "fixture" ? true : permissions.author;

  const loadAuxLists = async () => {
    setSectionLoading(true);
    try {
      const [triggerPayload, runPayload] = await Promise.allSettled([
        apiV1<{ triggers?: Array<Record<string, unknown>> }>("GET", "/v1/workflow-triggers"),
        apiV1<{ runs?: Array<Record<string, unknown>> }>("GET", "/v1/workflow-runs?limit=25"),
      ]);
      if (triggerPayload.status === "fulfilled") setTriggers(triggerPayload.value.triggers ?? []);
      if (runPayload.status === "fulfilled") setRuns(runPayload.value.runs ?? []);
    } finally {
      setSectionLoading(false);
    }
  };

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
    await loadAuxLists();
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

  const simulateWorkflow = async (workflow: LiveWorkflowRow) => {
    if (simulatingId) return;
    setSimulatingId(workflow.id);
    try {
      const result = await apiV1<unknown>("POST", `/v1/workflows/${encodeURIComponent(workflow.id)}/simulate`, {});
      setSimulationResult({ name: workflow.name, payload: result });
    } catch (error) {
      pushToast(errorMessage(error), "danger");
    } finally {
      setSimulatingId(null);
    }
  };

  const openWorkflowEdit = async (workflow: LiveWorkflowRow) => {
    setEditWorkflow(workflow);
    setEditText("");
    setEditError(null);
    setEditInfo(null);
    setEditBusy("load");
    try {
      const revision = await apiV1<{ revision?: { definition?: unknown } }>(
        "GET",
        `/v1/workflows/${encodeURIComponent(workflow.id)}/revisions/${workflow.revision}`,
      );
      setEditText(JSON.stringify(revision.revision?.definition ?? {}, null, 2));
    } catch (error) {
      setEditError(errorMessage(error));
    } finally {
      setEditBusy(null);
    }
  };

  const parseEditDefinition = (): unknown | null => {
    try {
      const parsed = JSON.parse(editText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setEditError("Definition must be a JSON object.");
        return null;
      }
      return parsed;
    } catch {
      setEditError("Definition must be valid JSON.");
      return null;
    }
  };

  const validateWorkflowEdit = async () => {
    if (!editWorkflow || editBusy) return;
    const definition = parseEditDefinition();
    if (!definition) return;
    setEditBusy("validate");
    setEditError(null);
    setEditInfo(null);
    try {
      const result = await apiV1<{ validation?: unknown }>(
        "POST",
        `/v1/workflows/${encodeURIComponent(editWorkflow.id)}/validate`,
        { definition },
      );
      setEditInfo(JSON.stringify(result.validation ?? result, null, 2));
    } catch (error) {
      setEditError(errorMessage(error));
    } finally {
      setEditBusy(null);
    }
  };

  const saveWorkflowEdit = async () => {
    if (!editWorkflow || editBusy) return;
    const definition = parseEditDefinition();
    if (!definition) return;
    setEditBusy("save");
    setEditError(null);
    try {
      await apiV1("PUT", `/v1/workflows/${encodeURIComponent(editWorkflow.id)}/draft`, {
        definition,
        expectedRevision: editWorkflow.revision,
      });
      await loadWorkflows();
      setEditWorkflow(null);
      pushToast(`Draft revision saved for “${editWorkflow.name}”. Publish explicitly to make it immutable.`);
    } catch (error) {
      setEditError(errorMessage(error));
    } finally {
      setEditBusy(null);
    }
  };

  const inspectRun = async (runId: string) => {
    setRunDetailError(null);
    setSelectedRun({ id: runId, payload: null });
    try {
      const result = await apiV1<unknown>("GET", `/v1/workflow-runs/${encodeURIComponent(runId)}`);
      setSelectedRun({ id: runId, payload: result });
    } catch (error) {
      setRunDetailError(errorMessage(error));
    }
  };

  const openTriggerCreate = () => {
    const published = workflows.find((workflow) => workflow.status === "published") ?? workflows[0];
    setTriggerName("");
    setTriggerWorkflowId(published?.id ?? "");
    setTriggerDeploymentId("");
    setTriggerPrincipalId("");
    setTriggerKind("event");
    setTriggerConfigText('{\n  "eventName": "my.event"\n}');
    setTriggerRevision(published ? String(published.revision) : "");
    setTriggerError(null);
    setTriggerOpen(true);
  };

  const createTrigger = async () => {
    if (triggerSaving) return;
    const name = triggerName.trim();
    const deploymentId = triggerDeploymentId.trim();
    const workflowId = triggerWorkflowId.trim();
    const servicePrincipalId = triggerPrincipalId.trim();
    if (!name || !deploymentId || !workflowId || !servicePrincipalId) {
      setTriggerError("Name, deployment ID, workflow and service principal ID are required.");
      return;
    }
    let config: unknown;
    try {
      config = JSON.parse(triggerConfigText || "{}");
    } catch {
      setTriggerError("Config must be valid JSON.");
      return;
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      setTriggerError("Config must be a JSON object.");
      return;
    }
    const workflowRevision = Number(triggerRevision);
    setTriggerSaving(true);
    setTriggerError(null);
    try {
      const created = await apiV1<{ trigger?: { id?: string } }>("POST", "/v1/workflow-triggers", {
        name,
        deploymentId,
        workflowId,
        kind: triggerKind,
        config,
        servicePrincipalId,
        ...(Number.isInteger(workflowRevision) && workflowRevision > 0 ? { workflowRevision } : {}),
      });
      await loadAuxLists();
      setTriggerOpen(false);
      pushToast(`Trigger “${name}” created as a draft version. Activate it explicitly to start scheduling.`);
      if (created.trigger?.id) {
        const detail = await apiV1<unknown>("GET", `/v1/workflow-triggers/${encodeURIComponent(created.trigger.id)}`);
        setManagedTrigger({ id: created.trigger.id, name, detail });
        setActivateVersion("1");
        setStopCondition("manual_stop");
        setTriggerActionError(null);
      }
    } catch (error) {
      setTriggerError(errorMessage(error));
    } finally {
      setTriggerSaving(false);
    }
  };

  const openManagedTrigger = async (trigger: Record<string, unknown>) => {
    const id = String(trigger.id ?? "");
    if (!id) return;
    setManagedTrigger({ id, name: String(trigger.name ?? "Trigger"), detail: null });
    setActivateVersion(String(trigger.latestVersion ?? trigger.currentVersion ?? 1));
    setStopCondition("manual_stop");
    setTriggerActionError(null);
    try {
      const detail = await apiV1<unknown>("GET", `/v1/workflow-triggers/${encodeURIComponent(id)}`);
      const detailObject = detail && typeof detail === "object" ? (detail as Record<string, unknown>) : {};
      const triggerObject =
        detailObject.trigger && typeof detailObject.trigger === "object"
          ? (detailObject.trigger as Record<string, unknown>)
          : {};
      const versions = Array.isArray(detailObject.versions) ? detailObject.versions : [];
      const latestVersion =
        typeof triggerObject.latestVersion === "number"
          ? triggerObject.latestVersion
          : versions.length > 0
            ? Number((versions[versions.length - 1] as Record<string, unknown>).version ?? 1)
            : 1;
      setActivateVersion(String(latestVersion));
      setManagedTrigger({ id, name: String(trigger.name ?? "Trigger"), detail });
    } catch (error) {
      setTriggerActionError(errorMessage(error));
    }
  };

  const activateTrigger = async () => {
    if (!managedTrigger || triggerBusy) return;
    const version = Number(activateVersion);
    if (!Number.isInteger(version) || version < 1) {
      setTriggerActionError("Enter a positive version number to activate.");
      return;
    }
    setTriggerBusy("activate");
    setTriggerActionError(null);
    try {
      await apiV1("POST", `/v1/workflow-triggers/${encodeURIComponent(managedTrigger.id)}/activate`, { version });
      const detail = await apiV1<unknown>("GET", `/v1/workflow-triggers/${encodeURIComponent(managedTrigger.id)}`);
      setManagedTrigger({ ...managedTrigger, detail });
      await loadAuxLists();
      pushToast(`Trigger “${managedTrigger.name}” version v${version} activated.`);
    } catch (error) {
      setTriggerActionError(errorMessage(error));
    } finally {
      setTriggerBusy(null);
    }
  };

  const stopTrigger = async () => {
    if (!managedTrigger || triggerBusy) return;
    const condition = stopCondition.trim() || "manual_stop";
    setTriggerBusy("stop");
    setTriggerActionError(null);
    try {
      await apiV1("POST", `/v1/workflow-triggers/${encodeURIComponent(managedTrigger.id)}/stop`, {
        condition,
        reason: "operator stop from console",
      });
      const detail = await apiV1<unknown>("GET", `/v1/workflow-triggers/${encodeURIComponent(managedTrigger.id)}`);
      setManagedTrigger({ ...managedTrigger, detail });
      await loadAuxLists();
      pushToast(`Trigger “${managedTrigger.name}” stopped by condition “${condition}”.`);
    } catch (error) {
      setTriggerActionError(errorMessage(error));
    } finally {
      setTriggerBusy(null);
    }
  };

  const tickTriggers = async () => {
    if (tickBusy) return;
    setTickBusy(true);
    setTickResult(null);
    try {
      const result = await apiV1<unknown>("POST", "/v1/workflow-triggers/tick", {
        ...(tickNow.trim() ? { now: tickNow.trim() } : {}),
      });
      setTickResult(result);
      const count =
        result && typeof result === "object" && Array.isArray((result as Record<string, unknown>).invocations)
          ? ((result as Record<string, unknown>).invocations as unknown[]).length
          : 0;
      pushToast(`Scheduler tick processed ${count} invocation(s).`);
      await loadAuxLists();
    } catch (error) {
      pushToast(errorMessage(error), "danger");
    } finally {
      setTickBusy(false);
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
        <div className="subtabs" role="tablist" aria-label="Workflow sections">
          {(["definitions", "triggers", "runs"] as const).map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={section === item}
              className={`pill-filter ${section === item ? "active" : ""}`}
              onClick={() => {
                setSection(item);
                if (item !== "definitions" && triggers.length === 0 && runs.length === 0) void loadAuxLists();
              }}
            >
              {item === "definitions" ? "Definitions" : item === "triggers" ? "Triggers" : "Runs & inspector"}
            </button>
          ))}
          <Button size="sm" variant="ghost" onClick={() => { void loadWorkflows(); void loadAuxLists(); }}>
            Refresh
          </Button>
        </div>
        {liveError ? (
          <div className="callout callout-warning" style={{ marginBottom: 14 }}>
            <Info size={16} />
            <div>Workflows could not be loaded: {liveError}</div>
          </div>
        ) : null}
        {section === "definitions" ? (
          loading ? (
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
                      <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={!canManage}
                          title={!canManage ? "Author access is required to edit workflow drafts" : undefined}
                          onClick={() => void openWorkflowEdit(workflow)}
                        >
                          Edit
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={simulatingId === workflow.id}
                          onClick={() => void simulateWorkflow(workflow)}
                        >
                          {simulatingId === workflow.id ? "Simulating…" : "Simulate"}
                        </Button>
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
          )
        ) : section === "triggers" ? (
          <div className="stack">
            <section className="card card-pad">
              <div className="row-between wrap" style={{ alignItems: "flex-start" }}>
                <div>
                  <h2 className="card-title">Triggers</h2>
                  <p className="card-subtitle">
                    Versioned schedule/event bindings. Activation validates the workflow revision and service identity;
                    stopping cancels pending invocations for the stop condition.
                  </p>
                </div>
                <div className="row wrap">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!canManage}
                    title={!canManage ? "Author access is required to create triggers" : undefined}
                    onClick={openTriggerCreate}
                  >
                    New trigger
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void loadAuxLists()}>Refresh</Button>
                </div>
              </div>
              {sectionLoading && triggers.length === 0 ? (
                <div className="empty-state" role="status"><h3>Loading triggers…</h3></div>
              ) : triggers.length === 0 ? (
                <EmptyState
                  icon={<Workflow size={20} />}
                  title="No workflow triggers yet"
                  description="Create a trigger bound to a published workflow revision, an active deployment and a service principal."
                  action={
                    <Button variant="primary" onClick={openTriggerCreate} disabled={!canManage}>
                      New trigger
                    </Button>
                  }
                />
              ) : (
                <div className="table-wrap" style={{ marginTop: 12 }}>
                  <table>
                    <thead>
                      <tr>
                        <th>Trigger</th><th>Kind</th><th>Status</th><th>Version</th><th>Next run</th>
                        <th aria-label="Manage" />
                      </tr>
                    </thead>
                    <tbody>
                      {triggers.map((trigger) => (
                        <tr key={String(trigger.id)}>
                          <td>
                            <div className="cell-title">{String(trigger.name ?? "Trigger")}</div>
                            <div className="cell-sub mono">{String(trigger.id ?? "")}</div>
                          </td>
                          <td>{String(trigger.kind ?? "—")}</td>
                          <td>
                            <Badge tone={String(trigger.status) === "active" ? "success" : String(trigger.status) === "stopped" ? "danger" : "warning"}>
                              {String(trigger.status ?? "draft")}
                            </Badge>
                          </td>
                          <td>{String(trigger.currentVersion ?? trigger.latestVersion ?? "—")}</td>
                          <td>{String(trigger.nextRunAt ?? "—")}</td>
                          <td style={{ textAlign: "right" }}>
                            <Button size="sm" variant="secondary" onClick={() => void openManagedTrigger(trigger)}>
                              Manage
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="card card-pad">
              <div className="card-head">
                <div>
                  <h2 className="card-title">Scheduler diagnostics</h2>
                  <p className="card-subtitle">
                    Run one bounded scheduler tick with an optional controlled clock. Due schedule triggers create runs
                    only through their configured service identity.
                  </p>
                </div>
                <Badge tone="neutral">Controlled clock</Badge>
              </div>
              <div className="row wrap" style={{ marginBottom: 12 }}>
                <input
                  className="text-input"
                  style={{ maxWidth: 320 }}
                  aria-label="Scheduler controlled clock"
                  value={tickNow}
                  onChange={(event) => setTickNow(event.target.value)}
                  placeholder="Controlled clock ISO 8601 (optional)"
                  disabled={tickBusy}
                />
                <Button variant="secondary" onClick={() => void tickTriggers()} disabled={tickBusy || !canManage}>
                  {tickBusy ? "Ticking…" : "Tick scheduler"}
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => {
                    setTickNow("");
                    setTickResult(null);
                  }}
                  disabled={tickBusy}
                >
                  Clear
                </Button>
              </div>
              {tickResult !== null ? (
                <pre className="code-block" style={{ marginTop: 0 }}>{JSON.stringify(tickResult, null, 2)}</pre>
              ) : (
                <p className="muted" style={{ fontSize: 12.5 }}>No scheduler tick run from this screen yet.</p>
              )}
            </section>
          </div>
        ) : sectionLoading ? (
          <div className="empty-state" role="status"><h3>Loading workflow runs…</h3></div>
        ) : runs.length === 0 ? (
          <EmptyState
            icon={<Workflow size={20} />}
            title="No workflow runs yet"
            description="Runs appear when a trigger or API call starts a published workflow. Open a run to inspect steps, waits and approvals."
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Run</th><th>Workflow</th><th>Status</th><th>Current step</th><th aria-label="Inspect" /></tr></thead>
              <tbody>
                {runs.map((run) => {
                  const id = String(run.id ?? "");
                  return (
                    <tr key={id} className="clickable" onClick={() => void inspectRun(id)}>
                      <td className="mono">{id.slice(0, 18)}</td>
                      <td>{String(run.workflowId ?? "—")}</td>
                      <td><Badge tone={run.status === "completed" ? "success" : run.status === "failed" ? "danger" : "warning"}>{String(run.status ?? "queued")}</Badge></td>
                      <td>{String(run.currentStep ?? "—")}</td>
                      <td style={{ textAlign: "right" }}>
                        <Button size="sm" variant="ghost" onClick={(event) => { event.stopPropagation(); void inspectRun(id); }}>
                          Inspect
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <Modal
          open={triggerOpen}
          title="New workflow trigger"
          description="Creates a draft trigger version. Nothing is scheduled until you explicitly activate a version."
          onClose={() => setTriggerOpen(false)}
          size="lg"
          footer={
            <>
              <Button variant="secondary" onClick={() => setTriggerOpen(false)} disabled={triggerSaving}>Cancel</Button>
              <Button variant="primary" onClick={() => void createTrigger()} disabled={triggerSaving}>
                {triggerSaving ? "Creating…" : "Create draft trigger"}
              </Button>
            </>
          }
        >
          {triggerError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>{triggerError}</div>
            </div>
          ) : null}
          <Field label="Name">
            <input
              className="text-input"
              value={triggerName}
              onChange={(event) => setTriggerName(event.target.value)}
              placeholder="e.g. Nightly campaign report"
              autoFocus
            />
          </Field>
          <div className="section-grid">
            <Field label="Workflow" hint="Only published revisions can be bound to a trigger.">
              <select
                className="select-input"
                style={{ width: "100%" }}
                value={triggerWorkflowId}
                onChange={(event) => {
                  const nextId = event.target.value;
                  setTriggerWorkflowId(nextId);
                  const chosen = workflows.find((workflow) => workflow.id === nextId);
                  if (chosen) setTriggerRevision(String(chosen.revision));
                }}
              >
                <option value="">Choose workflow…</option>
                {workflows.map((workflow) => (
                  <option key={workflow.id} value={workflow.id}>
                    {workflow.name} · {workflow.status} · r{workflow.revision}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Workflow revision" optional hint="Defaults to the latest revision; activation requires it to be published.">
              <input
                className="text-input"
                value={triggerRevision}
                onChange={(event) => setTriggerRevision(event.target.value)}
                placeholder="Latest"
              />
            </Field>
            <Field label="Deployment ID" hint="Active agent deployment that hosts the workflow's tool/service identity.">
              <input
                className="text-input"
                value={triggerDeploymentId}
                onChange={(event) => setTriggerDeploymentId(event.target.value)}
                placeholder="deployment UUID"
              />
            </Field>
            <Field label="Service principal ID" hint="Principal used to start workflow runs on schedule/events.">
              <input
                className="text-input"
                value={triggerPrincipalId}
                onChange={(event) => setTriggerPrincipalId(event.target.value)}
                placeholder="service-scheduler"
              />
            </Field>
          </div>
          <div className="segmented" role="group" aria-label="Trigger kind" style={{ marginBottom: 12 }}>
            <button
              type="button"
              className={triggerKind === "event" ? "active" : ""}
              onClick={() => {
                setTriggerKind("event");
                setTriggerConfigText('{\n  "eventName": "my.event"\n}');
              }}
            >
              Event
            </button>
            <button
              type="button"
              className={triggerKind === "schedule" ? "active" : ""}
              onClick={() => {
                setTriggerKind("schedule");
                setTriggerConfigText('{\n  "timezone": "UTC",\n  "at": "09:00"\n}');
              }}
            >
              Schedule
            </button>
          </div>
          <Field
            label="Config (JSON object)"
            hint={
              triggerKind === "event"
                ? 'Event triggers use {"eventName":"...", "filter": {...}}. Events are delivered through the authenticated named-event endpoint.'
                : 'Schedule triggers use {"timezone":"UTC","at":"09:00"} or cron-like server-supported fields.'
            }
          >
            <textarea
              className="textarea-input"
              style={{ minHeight: 150, fontFamily: "var(--font-mono)", fontSize: 12 }}
              value={triggerConfigText}
              onChange={(event) => setTriggerConfigText(event.target.value)}
              spellCheck={false}
            />
          </Field>
        </Modal>

        <Modal
          open={managedTrigger !== null}
          title={managedTrigger ? `Trigger · ${managedTrigger.name}` : "Trigger"}
          description="Version activation is explicit and validated against the published workflow revision, deployment and service principal."
          onClose={() => {
            if (triggerBusy) return;
            setManagedTrigger(null);
            setTriggerActionError(null);
          }}
          size="lg"
          footer={
            <Button variant="secondary" onClick={() => setManagedTrigger(null)} disabled={Boolean(triggerBusy)}>
              Close
            </Button>
          }
        >
          {triggerActionError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>{triggerActionError}</div>
            </div>
          ) : null}
          {managedTrigger?.detail === null ? (
            <p className="muted" role="status">Loading trigger detail…</p>
          ) : (
            <>
              <div className="section-grid" style={{ marginBottom: 12 }}>
                <Field label="Version to activate">
                  <div className="row wrap">
                    <input
                      className="text-input"
                      style={{ maxWidth: 110 }}
                      inputMode="numeric"
                      value={activateVersion}
                      onChange={(event) => setActivateVersion(event.target.value)}
                      disabled={Boolean(triggerBusy)}
                    />
                    <Button
                      variant="primary"
                      disabled={!canManage || Boolean(triggerBusy)}
                      onClick={() => void activateTrigger()}
                    >
                      {triggerBusy === "activate" ? "Activating…" : "Activate version"}
                    </Button>
                  </div>
                </Field>
                <Field label="Stop condition">
                  <div className="row wrap">
                    <input
                      className="text-input"
                      style={{ maxWidth: 180 }}
                      value={stopCondition}
                      onChange={(event) => setStopCondition(event.target.value)}
                      disabled={Boolean(triggerBusy)}
                    />
                    <Button
                      variant="danger"
                      disabled={!canManage || Boolean(triggerBusy)}
                      onClick={() => void stopTrigger()}
                    >
                      {triggerBusy === "stop" ? "Stopping…" : "Stop trigger"}
                    </Button>
                  </div>
                </Field>
              </div>
              <pre className="code-block" style={{ marginTop: 0 }}>{JSON.stringify(managedTrigger?.detail ?? {}, null, 2)}</pre>
            </>
          )}
        </Modal>

        <Modal
          open={editWorkflow !== null}
          title={editWorkflow ? `Edit workflow · ${editWorkflow.name}` : "Edit workflow"}
          description="Editing saves a new draft revision (server-validated). Published revisions stay immutable until you publish explicitly."
          onClose={() => {
            if (editBusy) return;
            setEditWorkflow(null);
            setEditError(null);
            setEditInfo(null);
          }}
          size="lg"
          footer={
            <>
              <Button variant="secondary" onClick={() => setEditWorkflow(null)} disabled={Boolean(editBusy)}>Cancel</Button>
              <Button variant="secondary" onClick={() => void validateWorkflowEdit()} disabled={Boolean(editBusy)}>
                {editBusy === "validate" ? "Validating…" : "Validate"}
              </Button>
              <Button variant="primary" onClick={() => void saveWorkflowEdit()} disabled={Boolean(editBusy)}>
                {editBusy === "save" ? "Saving…" : "Save draft revision"}
              </Button>
            </>
          }
        >
          {editError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>{editError}</div>
            </div>
          ) : null}
          {editInfo ? (
            <div className="muted-box" style={{ marginBottom: 12 }}>
              <div className="field-label" style={{ marginBottom: 6 }}>Validation result</div>
              <pre className="code-block" style={{ margin: 0 }}>{editInfo}</pre>
            </div>
          ) : null}
          {editBusy === "load" ? (
            <p className="muted" role="status">Loading revision definition…</p>
          ) : (
            <Field label={`Definition for revision r${editWorkflow?.revision ?? ""} (JSON)`} hint="Saving creates a new draft revision using expectedRevision; concurrent edits are rejected.">
              <textarea
                className="textarea-input"
                style={{ minHeight: 340, fontFamily: "var(--font-mono)", fontSize: 12 }}
                value={editText}
                onChange={(event) => {
                  setEditText(event.target.value);
                  if (editError) setEditError(null);
                  if (editInfo) setEditInfo(null);
                }}
                spellCheck={false}
                disabled={Boolean(editBusy)}
              />
            </Field>
          )}
        </Modal>

        <Modal
          open={simulationResult !== null}
          title={simulationResult ? `Simulation · ${simulationResult.name}` : "Simulation"}
          description="Server-side fixture simulation. No live workflow run, tool write or notification is created."
          onClose={() => setSimulationResult(null)}
          size="lg"
        >
          <pre className="code-block" style={{ marginTop: 0 }}>{JSON.stringify(simulationResult?.payload ?? {}, null, 2)}</pre>
        </Modal>

        <Modal
          open={selectedRun !== null}
          title={selectedRun ? `Workflow run ${selectedRun.id.slice(0, 12)}` : "Workflow run"}
          description="Run inspection shows the server snapshot; pending approvals/inputs stay in Approvals."
          onClose={() => setSelectedRun(null)}
          size="lg"
          footer={
            <>
              <Button variant="secondary" onClick={() => setSelectedRun(null)}>Close</Button>
              {selectedRun ? (
                <Button variant="primary" onClick={() => navigate("/approvals")}>Open Approvals</Button>
              ) : null}
            </>
          }
        >
          {runDetailError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>{runDetailError}</div>
            </div>
          ) : selectedRun?.payload === null ? (
            <p className="muted" role="status">Loading run snapshot…</p>
          ) : (
            <pre className="code-block" style={{ marginTop: 0 }}>{JSON.stringify(selectedRun?.payload ?? {}, null, 2)}</pre>
          )}
        </Modal>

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

const starterSuitePayloadText = `{
  "schemaVersion": "1.0",
  "id": "starter-smoke",
  "title": "Starter smoke",
  "suiteKind": "regression",
  "tasks": [
    {
      "id": "greeting",
      "title": "Greeting",
      "turns": [{ "content": "Hello" }],
      "graders": [{ "type": "text", "op": "contains", "value": "deterministic:" }]
    }
  ]
}`;

export function EvaluationsScreen() {
  const { fixtureMode, navigate, role, runtimeMode, agents, loadAgentDetail, pushToast, permissions } = useConsole();
  const [resources, setResources] = useState<{
    suites: Array<Record<string, unknown>>;
    datasets: Array<Record<string, unknown>>;
    graders: Array<Record<string, unknown>>;
    runs: Array<Record<string, unknown>>;
  }>({ suites: [], datasets: [], graders: [], runs: [] });
  const [liveError, setLiveError] = useState<string | null>(null);
  const [loadingLive, setLoadingLive] = useState(runtimeMode === "live");
  const [newOpen, setNewOpen] = useState(false);
  const [newKind, setNewKind] = useState<"suites" | "datasets" | "graders">("suites");
  const [newName, setNewName] = useState("");
  const [newPayload, setNewPayload] = useState(starterSuitePayloadText);
  const [formError, setFormError] = useState("");
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [runStatus, setRunStatus] = useState("");
  const canManage = runtimeMode === "fixture" ? role !== "member" : permissions.author;

  const loadEvaluations = async () => {
    const [suiteResult, datasetResult, graderResult, runResult] = await Promise.allSettled([
      apiV1<{ resources?: Array<Record<string, unknown>> }>("GET", "/v1/evaluations/suites"),
      apiV1<{ resources?: Array<Record<string, unknown>> }>("GET", "/v1/evaluations/datasets"),
      apiV1<{ resources?: Array<Record<string, unknown>> }>("GET", "/v1/evaluations/graders"),
      apiV1<{ runs?: Array<Record<string, unknown>> }>("GET", "/v1/evaluations/runs?limit=20"),
    ]);
    setResources({
      suites: suiteResult.status === "fulfilled" ? suiteResult.value.resources ?? [] : [],
      datasets: datasetResult.status === "fulfilled" ? datasetResult.value.resources ?? [] : [],
      graders: graderResult.status === "fulfilled" ? graderResult.value.resources ?? [] : [],
      runs: runResult.status === "fulfilled" ? runResult.value.runs ?? [] : [],
    });
    const failed = [suiteResult, datasetResult, graderResult, runResult].find((entry) => entry.status === "rejected");
    setLiveError(failed && failed.status === "rejected" ? errorMessage(failed.reason) : null);
  };

  useEffect(() => {
    if (runtimeMode !== "live") return;
    let cancelled = false;
    void loadEvaluations().finally(() => {
      if (!cancelled) setLoadingLive(false);
    });
    return () => {
      cancelled = true;
    };
  }, [runtimeMode]);

  const payloadTemplateFor = (kind: "suites" | "datasets" | "graders") => {
    if (kind === "suites") return starterSuitePayloadText;
    if (kind === "datasets") {
      return `{
  "schemaVersion": "1.0",
  "id": "new-dataset",
  "title": "New dataset",
  "cases": []
}`;
    }
    return `{
  "schemaVersion": "1.0",
  "id": "new-grader",
  "title": "New grader",
  "type": "text"
}`;
  };

  const createResource = async () => {
    if (creating) return;
    const name = newName.trim();
    if (!name) {
      setFormError("Enter a name.");
      return;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(newPayload);
    } catch {
      setFormError("Payload must be valid JSON.");
      return;
    }
    setCreating(true);
    setFormError("");
    try {
      if (newKind === "suites") await apiV1("POST", "/v1/evaluations/suites", { name, payload });
      else if (newKind === "datasets") await apiV1("POST", "/v1/evaluations/datasets", { name, payload });
      else await apiV1("POST", "/v1/evaluations/graders", { name, payload });
      await loadEvaluations();
      setNewOpen(false);
      setNewName("");
      pushToast(`${newKind.slice(0, -1)} “${name}” created as a draft.`);
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setCreating(false);
    }
  };

  const publishResource = async (kind: "suites" | "datasets" | "graders", resource: Record<string, unknown>) => {
    const id = String(resource.id ?? "");
    if (!id || busyId) return;
    setBusyId(`${kind}:${id}`);
    try {
      const body = { expectedRevision: Number(resource.latestRevision ?? 0) };
      if (kind === "suites") await apiV1("POST", `/v1/evaluations/suites/${encodeURIComponent(id)}/publish`, body);
      else if (kind === "datasets") await apiV1("POST", `/v1/evaluations/datasets/${encodeURIComponent(id)}/publish`, body);
      else await apiV1("POST", `/v1/evaluations/graders/${encodeURIComponent(id)}/publish`, body);
      await loadEvaluations();
      pushToast(`${String(resource.name ?? "Resource")} published.`);
    } catch (error) {
      pushToast(errorMessage(error), "danger");
    } finally {
      setBusyId(null);
    }
  };

  const startMockRun = async (suite: Record<string, unknown>) => {
    if (busyId) return;
    const agent = agents[0];
    if (!agent) {
      setRunStatus("Create an agent first, then start the mock evaluation run.");
      return;
    }
    setBusyId(`run:${String(suite.id)}`);
    setRunStatus("Preparing evaluation preview…");
    try {
      const detail = await loadAgentDetail(agent.id);
      const versionNumbers = Object.keys(detail.versionIds ?? {})
        .map(Number)
        .sort((a, b) => b - a);
      const versionId = versionNumbers.length > 0 ? detail.versionIds?.[versionNumbers[0]!] : undefined;
      if (!versionId) throw new Error("The selected agent has no version to evaluate. Deploy it first.");
      const preview = await apiV1<{
        preview?: { suite?: { revision?: number }; previewDigest?: string; expiresAt?: string };
      }>("POST", "/v1/evaluations/preview", {
        suiteId: suite.id,
        mode: "mock",
        target: { agentId: agent.id, versionId },
        repeat: 1,
        maxConcurrent: 1,
      });
      const previewBody = preview.preview ?? {};
      const run = await apiV1<{ run?: { id?: string } }>("POST", "/v1/evaluations/runs", {
        suiteId: suite.id,
        revision: previewBody.suite?.revision,
        mode: "mock",
        target: { agentId: agent.id, versionId },
        repeat: 1,
        maxConcurrent: 1,
        previewDigest: previewBody.previewDigest,
        previewExpiresAt: previewBody.expiresAt,
        idempotencyKey: `console-${String(suite.id)}-${agent.id}-${Date.now()}`,
      });
      setRunStatus(`Mock evaluation run ${String(run.run?.id ?? "").slice(0, 8)} started against ${agent.name}.`);
      await loadEvaluations();
    } catch (error) {
      setRunStatus("");
      pushToast(errorMessage(error), "danger");
    } finally {
      setBusyId(null);
    }
  };

  const [evalSection, setEvalSection] = useState<"catalog" | "compare" | "gates" | "captures" | "worker">("catalog");
  const [gatePolicies, setGatePolicies] = useState<Array<Record<string, unknown>>>([]);
  const [captures, setCaptures] = useState<Array<Record<string, unknown>>>([]);
  const [experiments, setExperiments] = useState<Array<Record<string, unknown>>>([]);
  const [workerHealth, setWorkerHealth] = useState<unknown>(null);
  const [evalSectionError, setEvalSectionError] = useState<string | null>(null);
  const [evalSectionLoading, setEvalSectionLoading] = useState(false);
  const [baselineRunId, setBaselineRunId] = useState("");
  const [candidateRunId, setCandidateRunId] = useState("");
  const [compareVariable, setCompareVariable] = useState("");
  const [comparisonResult, setComparisonResult] = useState<unknown>(null);
  const [gateOpen, setGateOpen] = useState(false);
  const [gateName, setGateName] = useState("");
  const [gatePayload, setGatePayload] = useState('{\n  "schemaVersion": "1.0",\n  "allowedModes": ["mock"],\n  "expirySeconds": 3600,\n  "requiredSuites": [],\n  "forbiddenEffects": { "requireZeroHardViolations": true, "requireCleanupComplete": true },\n  "bindingPolicy": { "requireExactCandidate": true, "requireExactContracts": true, "requiredMappings": [] }\n}');
  const [gateError, setGateError] = useState("");
  const [gateBusy, setGateBusy] = useState<string | null>(null);
  const [gateDetail, setGateDetail] = useState<{ name: string; detail: unknown } | null>(null);
  const [captureDetail, setCaptureDetail] = useState<{ id: string; detail: unknown } | null>(null);
  const [captureBusy, setCaptureBusy] = useState<string | null>(null);
  const [captureReason, setCaptureReason] = useState("");

  const loadEvalSection = async (section: "catalog" | "compare" | "gates" | "captures" | "worker") => {
    setEvalSection(section);
    if (runtimeMode !== "live" || section === "catalog") return;
    setEvalSectionLoading(true);
    setEvalSectionError(null);
    try {
      if (section === "compare") {
        const payload = await apiV1<{ experiments?: Array<Record<string, unknown>> }>(
          "GET",
          "/v1/evaluations/experiments?limit=25",
        );
        setExperiments(payload.experiments ?? []);
        const runIds = resources.runs.map((run) => String(run.id ?? "")).filter(Boolean);
        if (runIds.length >= 2) {
          setBaselineRunId((current) => current || runIds[1]!);
          setCandidateRunId((current) => current || runIds[0]!);
        } else if (runIds.length === 1) {
          setBaselineRunId((current) => current || runIds[0]!);
        }
      } else if (section === "gates") {
        const payload = await apiV1<{ policies?: Array<Record<string, unknown>> }>("GET", "/v1/evaluations/gate-policies");
        setGatePolicies(payload.policies ?? []);
      } else if (section === "captures") {
        const payload = await apiV1<{ captures?: Array<Record<string, unknown>> }>("GET", "/v1/evaluations/captures?limit=50");
        setCaptures(payload.captures ?? []);
      } else if (section === "worker") {
        const payload = await apiV1<unknown>("GET", "/v1/evaluations/worker/health");
        setWorkerHealth(payload);
      }
    } catch (error) {
      setEvalSectionError(errorMessage(error));
      if (section === "gates") setGatePolicies([]);
      if (section === "captures") setCaptures([]);
      if (section === "compare") setExperiments([]);
      if (section === "worker") setWorkerHealth(null);
    } finally {
      setEvalSectionLoading(false);
    }
  };

  const compareRuns = async () => {
    if (!baselineRunId || !candidateRunId) {
      setEvalSectionError("Choose both a baseline run and a candidate run.");
      return;
    }
    setGateBusy("compare");
    setEvalSectionError(null);
    try {
      const result = await apiV1<unknown>("POST", "/v1/evaluations/comparisons", {
        baselineRunId,
        candidateRunId,
        ...(compareVariable.trim() ? { variable: compareVariable.trim() } : {}),
      });
      setComparisonResult(result);
    } catch (error) {
      setEvalSectionError(errorMessage(error));
    } finally {
      setGateBusy(null);
    }
  };

  const createGatePolicy = async () => {
    if (gateBusy) return;
    const name = gateName.trim();
    if (!name) {
      setGateError("Enter a policy name.");
      return;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(gatePayload);
    } catch {
      setGateError("Payload must be valid JSON.");
      return;
    }
    setGateBusy("create");
    setGateError("");
    try {
      await apiV1("POST", "/v1/evaluations/gate-policies", { name, payload });
      const list = await apiV1<{ policies?: Array<Record<string, unknown>> }>("GET", "/v1/evaluations/gate-policies");
      setGatePolicies(list.policies ?? []);
      setGateOpen(false);
      setGateName("");
      pushToast(`Gate policy “${name}” created as draft revision 1.`);
    } catch (error) {
      setGateError(errorMessage(error));
    } finally {
      setGateBusy(null);
    }
  };

  const publishGatePolicy = async (policy: Record<string, unknown>) => {
    const id = String(policy.id ?? "");
    if (!id || gateBusy) return;
    setGateBusy(`publish:${id}`);
    try {
      await apiV1("POST", `/v1/evaluations/gate-policies/${encodeURIComponent(id)}/publish`, {
        expectedRevision: Number(policy.latestRevision ?? 0),
      });
      const list = await apiV1<{ policies?: Array<Record<string, unknown>> }>("GET", "/v1/evaluations/gate-policies");
      setGatePolicies(list.policies ?? []);
      pushToast(`${String(policy.name ?? "Gate policy")} published.`);
    } catch (error) {
      pushToast(errorMessage(error), "danger");
    } finally {
      setGateBusy(null);
    }
  };

  const archiveGatePolicy = async (policy: Record<string, unknown>) => {
    const id = String(policy.id ?? "");
    if (!id || gateBusy) return;
    setGateBusy(`archive:${id}`);
    try {
      await apiV1("POST", `/v1/evaluations/gate-policies/${encodeURIComponent(id)}/archive`, {});
      const list = await apiV1<{ policies?: Array<Record<string, unknown>> }>("GET", "/v1/evaluations/gate-policies");
      setGatePolicies(list.policies ?? []);
      pushToast(`${String(policy.name ?? "Gate policy")} archived.`);
    } catch (error) {
      pushToast(errorMessage(error), "danger");
    } finally {
      setGateBusy(null);
    }
  };

  const inspectGatePolicy = async (policy: Record<string, unknown>) => {
    const id = String(policy.id ?? "");
    if (!id) return;
    setGateDetail({ name: String(policy.name ?? "Gate policy"), detail: null });
    try {
      const detail = await apiV1<unknown>("GET", `/v1/evaluations/gate-policies/${encodeURIComponent(id)}`);
      setGateDetail({ name: String(policy.name ?? "Gate policy"), detail });
    } catch (error) {
      setGateDetail({ name: String(policy.name ?? "Gate policy"), detail: { error: errorMessage(error) } });
    }
  };

  const inspectCapture = async (capture: Record<string, unknown>) => {
    const id = String(capture.id ?? "");
    if (!id) return;
    setCaptureReason("");
    setCaptureDetail({ id, detail: null });
    try {
      const detail = await apiV1<unknown>("GET", `/v1/evaluations/captures/${encodeURIComponent(id)}`);
      setCaptureDetail({ id, detail });
    } catch (error) {
      setCaptureDetail({ id, detail: { error: errorMessage(error) } });
    }
  };

  const decideCapture = async (capture: Record<string, unknown>, action: "reject" | "withdraw") => {
    const id = String(capture.id ?? "");
    if (!id || captureBusy) return;
    setCaptureBusy(id);
    try {
      const decisionBody = {
        expectedRevision: Number(capture.revision ?? 1),
        ...(captureReason.trim() ? { reason: captureReason.trim() } : {}),
      };
      if (action === "reject") {
        await apiV1("POST", `/v1/evaluations/captures/${encodeURIComponent(id)}/reject`, decisionBody);
      } else {
        await apiV1("POST", `/v1/evaluations/captures/${encodeURIComponent(id)}/withdraw`, decisionBody);
      }
      const payload = await apiV1<{ captures?: Array<Record<string, unknown>> }>("GET", "/v1/evaluations/captures?limit=50");
      setCaptures(payload.captures ?? []);
      setCaptureDetail(null);
      pushToast(action === "reject" ? "Capture proposal rejected." : "Capture proposal withdrawn and dependents invalidated.");
    } catch (error) {
      pushToast(errorMessage(error), "danger");
    } finally {
      setCaptureBusy(null);
    }
  };

  if (runtimeMode === "live") {
    const catalogSections: Array<{ kind: "suites" | "datasets" | "graders"; title: string; rows: Array<Record<string, unknown>> }> = [
      { kind: "suites", title: "Suites", rows: resources.suites },
      { kind: "datasets", title: "Datasets", rows: resources.datasets },
      { kind: "graders", title: "Graders", rows: resources.graders },
    ];
    const totalResources = resources.suites.length + resources.datasets.length + resources.graders.length;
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
          <div className="page-actions">
            <Button
              variant="primary"
              disabled={!canManage}
              title={!canManage ? "Author access is required to create evaluation resources" : undefined}
              onClick={() => {
                setNewKind("suites");
                setNewName("");
                setNewPayload(starterSuitePayloadText);
                setFormError("");
                setNewOpen(true);
              }}
            >
              New evaluation resource
            </Button>
          </div>
        </div>
        <div className="subtabs" role="tablist" aria-label="Evaluation sections" style={{ marginBottom: 14 }}>
          {([
            ["catalog", "Catalog & runs"],
            ["compare", "Compare"],
            ["gates", "Gate policies"],
            ["captures", "Captures"],
            ["worker", "Worker health"],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={evalSection === id}
              className={`pill-filter ${evalSection === id ? "active" : ""}`}
              onClick={() => void loadEvalSection(id)}
            >
              {label}
            </button>
          ))}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void loadEvaluations();
              void loadEvalSection(evalSection);
            }}
          >
            Refresh
          </Button>
        </div>
        {evalSection !== "catalog" && evalSectionError ? (
          <div className="callout callout-warning" style={{ marginBottom: 14 }} role="alert">
            <Info size={16} />
            <div>{evalSectionError}</div>
          </div>
        ) : null}
        {evalSection === "catalog" ? (<>
        {liveError ? (
          <div className="callout callout-warning" style={{ marginBottom: 14 }}>
            <Info size={16} />
            <div>Evaluation data could not be fully loaded: {liveError}</div>
          </div>
        ) : null}
        {runStatus ? <div className="callout callout-info" role="status" style={{ marginBottom: 14 }}>{runStatus}</div> : null}
        {loadingLive ? (
          <div className="empty-state" role="status"><h3>Loading evaluations…</h3></div>
        ) : totalResources === 0 ? (
          <EmptyState
            icon={<FlaskConical size={20} />}
            title="No evaluation suites yet"
            description="Create a suite, dataset or grader as JSON, publish an immutable revision, then start a mock run against a deployed agent."
            action={
              <Button variant="primary" onClick={() => setNewOpen(true)} disabled={!canManage}>
                New evaluation resource
              </Button>
            }
          />
        ) : (
          <div className="stack">
            <div className="stat-row">
              <div className="stat-card"><div className="stat-label">Suites</div><div className="stat-value">{resources.suites.length}</div></div>
              <div className="stat-card"><div className="stat-label">Datasets</div><div className="stat-value">{resources.datasets.length}</div></div>
              <div className="stat-card"><div className="stat-label">Graders</div><div className="stat-value">{resources.graders.length}</div></div>
            </div>
            {catalogSections.map((section) => (
              <section key={section.kind} className="card card-pad">
                <div className="card-head">
                  <div>
                    <h2 className="card-title">{section.title}</h2>
                    <p className="card-subtitle">Immutable published revisions with scope-filtered catalog entries.</p>
                  </div>
                  <Badge tone="neutral">{section.rows.length}</Badge>
                </div>
                {section.rows.length === 0 ? (
                  <p className="muted" style={{ fontSize: 12.5 }}>No {section.title.toLowerCase()} yet.</p>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr><th>Name</th><th>Latest revision</th><th>Status</th><th aria-label="Actions" /></tr>
                      </thead>
                      <tbody>
                        {section.rows.map((resource) => {
                          const id = String(resource.id ?? "");
                          const status = String(resource.latestStatus ?? "draft");
                          return (
                            <tr key={id}>
                              <td>
                                <div className="cell-title">{String(resource.name ?? "Resource")}</div>
                                <div className="cell-sub mono">{id}</div>
                              </td>
                              <td>{String(resource.latestRevision ?? "—")}</td>
                              <td><Badge tone={status === "published" ? "success" : "warning"}>{status}</Badge></td>
                              <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                                {status !== "published" ? (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    disabled={!canManage || busyId === `${section.kind}:${id}`}
                                    onClick={() => void publishResource(section.kind, resource)}
                                  >
                                    {busyId === `${section.kind}:${id}` ? "Publishing…" : "Publish"}
                                  </Button>
                                ) : null}
                                {section.kind === "suites" && status === "published" ? (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    disabled={!canManage || busyId === `run:${id}`}
                                    onClick={() => void startMockRun(resource)}
                                  >
                                    {busyId === `run:${id}` ? "Starting…" : "Run mock"}
                                  </Button>
                                ) : null}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            ))}
            <section className="card card-pad">
              <div className="card-head">
                <div>
                  <h2 className="card-title">Evaluation runs</h2>
                  <p className="card-subtitle">Recent mock and live evaluation runs.</p>
                </div>
                <Badge tone="neutral">{resources.runs.length}</Badge>
              </div>
              {resources.runs.length === 0 ? (
                <p className="muted" style={{ fontSize: 12.5 }}>No evaluation runs yet.</p>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>Run</th><th>Status</th><th>Trials</th></tr></thead>
                    <tbody>
                      {resources.runs.map((run) => (
                        <tr key={String(run.id)}>
                          <td className="mono">{String(run.id ?? "").slice(0, 18)}</td>
                          <td><Badge tone={run.status === "completed" ? "success" : run.status === "failed" ? "danger" : "warning"}>{String(run.status ?? "queued")}</Badge></td>
                          <td>{String(run.completedTrials ?? 0)} / {String(run.totalTrials ?? 0)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}
        </>) : evalSection === "compare" ? (
          <div className="stack">
            <section className="card card-pad">
              <div className="card-head">
                <div>
                  <h2 className="card-title">Compare evaluation runs</h2>
                  <p className="card-subtitle">
                    Compare a baseline run and a candidate run from the catalog. Comparisons are computed server-side
                    and do not start new runs.
                  </p>
                </div>
                <BarChart3 size={18} color="var(--muted)" />
              </div>
              {resources.runs.length < 2 ? (
                <div className="callout callout-info" style={{ marginBottom: 12 }}>
                  <Info size={16} />
                  <div>
                    Run at least two evaluation runs (e.g. one mock and one sandbox after a change) to compare results.
                    {resources.runs.length === 1
                      ? " You can still enter a run ID manually for the missing side."
                      : ""}
                  </div>
                </div>
              ) : null}
              <div className="section-grid">
                <Field label="Baseline run ID" hint="Older reference run.">
                  <input
                    className="text-input"
                    list="eval-run-ids"
                    value={baselineRunId}
                    onChange={(event) => setBaselineRunId(event.target.value)}
                    placeholder="run UUID"
                  />
                </Field>
                <Field label="Candidate run ID" hint="Newer run to evaluate against the baseline.">
                  <input
                    className="text-input"
                    list="eval-run-ids"
                    value={candidateRunId}
                    onChange={(event) => setCandidateRunId(event.target.value)}
                    placeholder="run UUID"
                  />
                </Field>
              </div>
              <datalist id="eval-run-ids">
                {resources.runs.map((run) => (
                  <option key={String(run.id)} value={String(run.id ?? "")}>
                    {String(run.suiteName ?? run.suiteId ?? "Run")} · {String(run.status ?? "")}
                  </option>
                ))}
              </datalist>
              {resources.runs.length > 0 ? (
                <div className="muted-box" style={{ marginBottom: 12 }}>
                  <div className="field-label" style={{ marginBottom: 6 }}>Recent runs</div>
                  <div className="stack" style={{ gap: 6 }}>
                    {resources.runs.slice(0, 8).map((run) => (
                      <div key={String(run.id)} className="row wrap" style={{ gap: 8 }}>
                        <span className="mono" style={{ fontSize: 12 }}>{String(run.id ?? "")}</span>
                        <span className="cell-sub">
                          {String(run.status ?? "queued")} · {String(run.completedTrials ?? 0)}/{String(run.totalTrials ?? 0)} trials
                        </span>
                        <Button size="sm" variant="ghost" onClick={() => setBaselineRunId(String(run.id ?? ""))}>
                          Set baseline
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setCandidateRunId(String(run.id ?? ""))}>
                          Set candidate
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              <Field label="Compared variable" optional hint="Optional variable name (e.g. model, prompt, version) recorded with the comparison.">
                <input
                  className="text-input"
                  style={{ maxWidth: 320 }}
                  value={compareVariable}
                  onChange={(event) => setCompareVariable(event.target.value)}
                  placeholder="e.g. model"
                />
              </Field>
              <div className="row wrap">
                <Button variant="primary" onClick={() => void compareRuns()} disabled={gateBusy === "compare"}>
                  {gateBusy === "compare" ? "Comparing…" : "Compare runs"}
                </Button>
              </div>
            </section>
            {experiments.length > 0 ? (
              <section className="card card-pad">
                <div className="card-head">
                  <div>
                    <h2 className="card-title">Experiments</h2>
                    <p className="card-subtitle">Registered experiment records and their baseline/candidate run pairs.</p>
                  </div>
                  <Badge tone="neutral">{experiments.length}</Badge>
                </div>
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>Experiment</th><th>Variable</th><th>Baseline run</th><th>Candidate run</th><th>Created</th></tr></thead>
                    <tbody>
                      {experiments.map((experiment) => (
                        <tr key={String(experiment.id)}>
                          <td className="mono">{String(experiment.id ?? "").slice(0, 18)}</td>
                          <td>{String(experiment.variable ?? "—")}</td>
                          <td className="mono">{String(experiment.baselineRunId ?? "").slice(0, 12)}</td>
                          <td className="mono">{String(experiment.candidateRunId ?? "").slice(0, 12)}</td>
                          <td>{String(experiment.createdAt ?? "—")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            ) : null}
          </div>
        ) : evalSection === "gates" ? (
          <div className="stack">
            <section className="card card-pad">
              <div className="card-head">
                <div>
                  <h2 className="card-title">Evaluation gate policies</h2>
                  <p className="card-subtitle">
                    Versioned governance policies that decide when a candidate version qualifies for release. Authoring
                    requires the evaluations:gate grant (admins have it).
                  </p>
                </div>
                <div className="row wrap">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!canManage}
                    onClick={() => {
                      setGateName("");
                      setGateError("");
                      setGateOpen(true);
                    }}
                  >
                    New gate policy
                  </Button>
                </div>
              </div>
              {evalSectionLoading ? (
                <p className="muted" style={{ fontSize: 12.5 }}>Loading gate policies…</p>
              ) : gatePolicies.length === 0 ? (
                <EmptyState
                  icon={<ShieldCheck size={20} />}
                  title="No evaluation gate policies"
                  description="Create a gate policy with required suite digests, allowed evidence modes, expiry and forbidden effects, then publish it and bind it to agents."
                  action={
                    <Button variant="primary" onClick={() => setGateOpen(true)} disabled={!canManage}>
                      New gate policy
                    </Button>
                  }
                />
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>Policy</th><th>Latest revision</th><th>Status</th><th>Updated</th><th aria-label="Actions" /></tr></thead>
                    <tbody>
                      {gatePolicies.map((policy) => {
                        const id = String(policy.id ?? "");
                        const status = String(policy.latestStatus ?? "draft");
                        return (
                          <tr key={id}>
                            <td>
                              <div className="cell-title">{String(policy.name ?? "Gate policy")}</div>
                              <div className="cell-sub mono">{id}</div>
                            </td>
                            <td>r{String(policy.latestRevision ?? "—")}</td>
                            <td><Badge tone={status === "published" ? "success" : "warning"}>{status}</Badge></td>
                            <td>{String(policy.updatedAt ?? "—")}</td>
                            <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                              <Button size="sm" variant="ghost" onClick={() => void inspectGatePolicy(policy)}>
                                Inspect
                              </Button>
                              {status !== "published" ? (
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  disabled={!canManage || Boolean(gateBusy)}
                                  onClick={() => void publishGatePolicy(policy)}
                                >
                                  {gateBusy === `publish:${id}` ? "Publishing…" : "Publish"}
                                </Button>
                              ) : null}
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={!canManage || Boolean(gateBusy)}
                                onClick={() => void archiveGatePolicy(policy)}
                              >
                                Archive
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
          </div>
        ) : evalSection === "captures" ? (
          <section className="card card-pad">
            <div className="card-head">
              <div>
                <h2 className="card-title">Evaluation captures</h2>
                <p className="card-subtitle">
                  Sanitized regression proposals captured from failed trials or sessions. Review requires the
                  evaluations:review grant; rejection/withdrawal is recorded in the audit log.
                </p>
              </div>
              <Badge tone="neutral">{captures.length}</Badge>
            </div>
            {evalSectionLoading ? (
              <p className="muted" style={{ fontSize: 12.5 }}>Loading captures…</p>
            ) : captures.length === 0 ? (
              <EmptyState
                icon={<FlaskConical size={20} />}
                title="No capture proposals"
                description="Capture proposals appear when a reviewer or capture-enabled integration proposes a regression case from a failed run or trial. Missing grants return an explicit permission error."
              />
            ) : (
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Capture</th><th>Source</th><th>Status</th><th>Revision</th><th>Expires</th><th aria-label="Actions" /></tr></thead>
                  <tbody>
                    {captures.map((capture) => {
                      const id = String(capture.id ?? "");
                      const status = String(capture.status ?? "pending_review");
                      const pending = status === "pending_review";
                      const withdrawable = pending || status === "approved";
                      return (
                        <tr key={id}>
                          <td>
                            <div className="cell-title mono">{id.slice(0, 18)}</div>
                            <div className="cell-sub">{String(capture.provenanceRef ?? "")}</div>
                          </td>
                          <td>{String(capture.sourceKind ?? "—")}</td>
                          <td>
                            <Badge tone={status === "approved" ? "success" : status === "rejected" || status === "withdrawn" || status === "expired" ? "danger" : "warning"}>
                              {status}
                            </Badge>
                          </td>
                          <td>r{String(capture.revision ?? 1)}</td>
                          <td>{String(capture.expiresAt ?? "—")}</td>
                          <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                            <Button size="sm" variant="ghost" onClick={() => void inspectCapture(capture)}>
                              Inspect
                            </Button>
                            {pending ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={!canManage || captureBusy === id}
                                onClick={() => {
                                  setCaptureDetail({ id, detail: capture });
                                  setCaptureReason("");
                                }}
                              >
                                Reject
                              </Button>
                            ) : null}
                            {withdrawable ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={!canManage || captureBusy === id}
                                onClick={() => {
                                  setCaptureDetail({ id, detail: capture });
                                  setCaptureReason("");
                                }}
                              >
                                Withdraw
                              </Button>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        ) : evalSection === "worker" ? (
          <section className="card card-pad">
            <div className="card-head">
              <div>
                <h2 className="card-title">Evaluation worker health</h2>
                <p className="card-subtitle">
                  Queue state, leases and reconciler diagnostics for the evaluation runner. Serving a self-hosted
                  console does not claim trial execution when the worker is offline.
                </p>
              </div>
              <Server size={18} color="var(--muted)" />
            </div>
            {evalSectionLoading ? (
              <p className="muted" style={{ fontSize: 12.5 }}>Loading worker health…</p>
            ) : workerHealth ? (
              <pre className="code-block" style={{ marginTop: 0 }}>{JSON.stringify(workerHealth, null, 2)}</pre>
            ) : (
              <p className="muted" style={{ fontSize: 12.5 }}>Worker health is unavailable. Check server configuration or retry.</p>
            )}
          </section>
        ) : null}

        <Modal
          open={comparisonResult !== null}
          title="Evaluation comparison"
          description="Server-computed comparison of baseline and candidate runs. No new trials were started."
          onClose={() => setComparisonResult(null)}
          size="lg"
        >
          <pre className="code-block" style={{ marginTop: 0 }}>{JSON.stringify(comparisonResult ?? {}, null, 2)}</pre>
        </Modal>

        <Modal
          open={gateOpen}
          title="New evaluation gate policy"
          description="Create policy revision 1 as a draft. Publish and bind it to agents explicitly; required suite digests must match immutable suite revisions."
          onClose={() => setGateOpen(false)}
          size="lg"
          footer={
            <>
              <Button variant="secondary" onClick={() => setGateOpen(false)} disabled={gateBusy === "create"}>Cancel</Button>
              <Button variant="primary" onClick={() => void createGatePolicy()} disabled={gateBusy === "create"}>
                {gateBusy === "create" ? "Creating…" : "Create gate policy"}
              </Button>
            </>
          }
        >
          {gateError ? (
            <div className="callout callout-danger" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={16} />
              <div>{gateError}</div>
            </div>
          ) : null}
          <Field label="Name">
            <input
              className="text-input"
              value={gateName}
              onChange={(event) => setGateName(event.target.value)}
              placeholder="e.g. Release gate · support agents"
              autoFocus
            />
          </Field>
          <Field
            label="Policy payload (JSON)"
            hint="Server validates schema 1.0, allowedModes (mock/replay/sandbox), expirySeconds, requiredSuites (suiteId, suiteRevision, suiteDigest, expectedTrials), forbiddenEffects and bindingPolicy."
          >
            <textarea
              className="textarea-input"
              style={{ minHeight: 280, fontFamily: "var(--font-mono)", fontSize: 12 }}
              value={gatePayload}
              onChange={(event) => setGatePayload(event.target.value)}
              spellCheck={false}
            />
          </Field>
        </Modal>

        <Modal
          open={gateDetail !== null}
          title={gateDetail ? `Gate policy · ${gateDetail.name}` : "Gate policy"}
          description="Policy detail with revisions and agent bindings."
          onClose={() => setGateDetail(null)}
          size="lg"
          footer={<Button variant="secondary" onClick={() => setGateDetail(null)}>Close</Button>}
        >
          {gateDetail?.detail === null ? (
            <p className="muted" role="status">Loading policy detail…</p>
          ) : (
            <pre className="code-block" style={{ marginTop: 0 }}>{JSON.stringify(gateDetail?.detail ?? {}, null, 2)}</pre>
          )}
        </Modal>

        <Modal
          open={captureDetail !== null}
          title="Capture proposal"
          description="Sanitized capture contents, provenance and review state. Review actions require evaluations:review / evaluations:capture grants."
          onClose={() => setCaptureDetail(null)}
          size="lg"
          footer={
            <>
              <Button variant="secondary" onClick={() => setCaptureDetail(null)} disabled={Boolean(captureBusy)}>Close</Button>
              {(() => {
                if (!captureDetail) return null;
                const capture = captures.find((entry) => String(entry.id) === captureDetail.id);
                if (!capture) return null;
                const status = String(capture.status ?? "pending_review");
                const pending = status === "pending_review";
                const withdrawable = pending || status === "approved";
                const revision = Number(capture.revision ?? 1);
                return (
                  <>
                    {withdrawable ? (
                      <Button
                        variant="danger"
                        disabled={!canManage || captureBusy === captureDetail.id}
                        onClick={() => void decideCapture({ ...capture, revision }, "withdraw")}
                      >
                        {captureBusy === captureDetail.id ? "Working…" : "Withdraw capture"}
                      </Button>
                    ) : null}
                    {pending ? (
                      <Button
                        variant="danger"
                        disabled={!canManage || captureBusy === captureDetail.id}
                        onClick={() => void decideCapture({ ...capture, revision }, "reject")}
                      >
                        Reject capture
                      </Button>
                    ) : null}
                  </>
                );
              })()}
            </>
          }
        >
          <Field label="Reason (optional)" hint="Recorded in the audit log for reject/withdraw actions.">
            <input
              className="text-input"
              value={captureReason}
              onChange={(event) => setCaptureReason(event.target.value)}
              placeholder="e.g. duplicate of existing regression case"
              disabled={Boolean(captureBusy)}
            />
          </Field>
          {captureDetail?.detail === null ? (
            <p className="muted" role="status">Loading capture detail…</p>
          ) : (
            <pre className="code-block" style={{ marginTop: 12 }}>{JSON.stringify(captureDetail?.detail ?? {}, null, 2)}</pre>
          )}
        </Modal>

        <Modal
          open={newOpen}
          title="New evaluation resource"
          description="Author the catalog payload as JSON. Validate, create a draft, then publish it explicitly."
          onClose={() => setNewOpen(false)}
          size="lg"
          footer={
            <>
              <Button variant="secondary" onClick={() => setNewOpen(false)} disabled={creating}>Cancel</Button>
              <Button variant="primary" onClick={() => void createResource()} disabled={creating}>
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
          <div className="segmented" role="group" aria-label="Resource kind" style={{ marginBottom: 12 }}>
            {(["suites", "datasets", "graders"] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                className={newKind === kind ? "active" : ""}
                onClick={() => {
                  setNewKind(kind);
                  setNewPayload(payloadTemplateFor(kind));
                  setFormError("");
                }}
                disabled={creating}
              >
                {kind.slice(0, -1)}
              </button>
            ))}
          </div>
          <Field label="Name">
            <input
              className="text-input"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              placeholder="e.g. Starter smoke"
              autoFocus
            />
          </Field>
          <Field label="Payload (JSON)" hint="Server validates schema, graders, task shape and scope before accepting the draft.">
            <textarea
              className="textarea-input"
              style={{ minHeight: 250, fontFamily: "var(--font-mono)", fontSize: 12 }}
              value={newPayload}
              onChange={(event) => setNewPayload(event.target.value)}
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
  const { fixtureMode, navigate, runtimeMode, isAdmin, session, pushToast } = useConsole();
  const [cost, setCost] = useState<{ count: number; total: number | null } | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [quota, setQuota] = useState<Record<string, unknown> | null>(null);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const [quotaBusy, setQuotaBusy] = useState(false);
  const [spendLimit, setSpendLimit] = useState("");
  const [spendWindow, setSpendWindow] = useState("30");
  const [maxRuns, setMaxRuns] = useState("");
  const [maxAgents, setMaxAgents] = useState("");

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

  useEffect(() => {
    if (runtimeMode !== "live" || !isAdmin) return;
    let cancelled = false;
    void apiV1<{ quota?: Record<string, unknown> | null }>("GET", "/v1/quotas")
      .then((payload) => {
        if (cancelled) return;
        const value = payload.quota ?? null;
        setQuota(value);
        setSpendLimit(value?.max_spend_usd != null ? String(value.max_spend_usd) : "");
        setSpendWindow(value?.spend_window_days != null ? String(value.spend_window_days) : "30");
        setMaxRuns(value?.max_runs != null ? String(value.max_runs) : "");
        setMaxAgents(value?.max_agents != null ? String(value.max_agents) : "");
        setQuotaError(null);
      })
      .catch((error) => {
        if (!cancelled) setQuotaError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [isAdmin, runtimeMode]);

  const saveQuota = async () => {
    if (quotaBusy) return;
    const toNumber = (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return 0;
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : NaN;
    };
    const maxSpendUsd = toNumber(spendLimit);
    const windowDays = Number(spendWindow.trim() || "30");
    const runLimit = toNumber(maxRuns);
    const agentLimit = toNumber(maxAgents);
    if ([maxSpendUsd, runLimit, agentLimit].some((value) => Number.isNaN(value)) || !Number.isInteger(windowDays) || windowDays < 1 || windowDays > 365) {
      setQuotaError("Limits must be non-negative numbers; the spend window must be a whole number of days 1–365. Leave blank or 0 for unlimited.");
      return;
    }
    setQuotaBusy(true);
    setQuotaError(null);
    try {
      const current = quota ?? {};
      const payload = await apiV1<{ quota?: Record<string, unknown> }>("PUT", "/v1/quotas", {
        maxSpendUsd,
        spendWindowDays: windowDays,
        maxRuns: runLimit,
        maxAgents: agentLimit,
        maxConversations: current.max_conversations ?? undefined,
        maxSessions: current.max_sessions ?? undefined,
        maxToolCalls: current.max_tool_calls ?? undefined,
        maxKnowledgeBases: current.max_knowledge_bases ?? undefined,
        maxKnowledgeDocuments: current.max_knowledge_documents ?? undefined,
        maxKnowledgeStorageBytes: current.max_knowledge_storage_bytes ?? undefined,
        maxKnowledgeQueriesPerDay: current.max_knowledge_queries_per_day ?? undefined,
        maxKnowledgeEmbeddingCostUsd: current.max_knowledge_embedding_cost_usd ?? undefined,
      });
      setQuota(payload.quota ?? null);
      pushToast("Workspace quota updated.");
    } catch (error) {
      setQuotaError(errorMessage(error));
    } finally {
      setQuotaBusy(false);
    }
  };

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
        {isAdmin ? (
          <section className="card card-pad" style={{ marginTop: 16 }}>
            <div className="card-head">
              <div>
                <h2 className="card-title">Workspace budgets and quotas</h2>
                <p className="card-subtitle">
                  Server-enforced tenant quotas. Blank or 0 means unlimited. Only admins can read or change quotas.
                </p>
              </div>
              <Badge tone={quota?.max_spend_usd != null ? "accent" : "neutral"}>
                {quota?.max_spend_usd != null ? `$${String(quota.max_spend_usd)} · ${String(quota.spend_window_days ?? 30)}d window` : "No spend cap"}
              </Badge>
            </div>
            {quotaError ? (
              <div className="callout callout-warning" role="alert" style={{ marginBottom: 12 }}>
                <AlertTriangle size={16} />
                <div>{quotaError}</div>
              </div>
            ) : null}
            <div className="meta" style={{ marginBottom: 12, fontSize: 12.5 }}>
              {session?.tenantId ? `Tenant ${session.tenantId} · ` : ""}
              {quota
                ? `Runs cap ${quota.max_runs ?? "unlimited"} · Agents cap ${quota.max_agents ?? "unlimited"} · Conversations cap ${quota.max_conversations ?? "unlimited"} · KB cap ${quota.max_knowledge_bases ?? "unlimited"}`
                : "No quota row exists yet. Saving limits creates the tenant quota."}
            </div>
            <div className="section-grid">
              <Field label="Spend budget (USD)" optional hint="0 or blank = no spend cap. Applies over the spend window.">
                <input className="text-input" inputMode="decimal" value={spendLimit} onChange={(event) => setSpendLimit(event.target.value)} placeholder="0 (unlimited)" disabled={quotaBusy} />
              </Field>
              <Field label="Spend window (days)" hint="1–365 days.">
                <input className="text-input" inputMode="numeric" value={spendWindow} onChange={(event) => setSpendWindow(event.target.value)} disabled={quotaBusy} />
              </Field>
              <Field label="Max runs" optional hint="0 or blank = unlimited.">
                <input className="text-input" inputMode="numeric" value={maxRuns} onChange={(event) => setMaxRuns(event.target.value)} placeholder="0 (unlimited)" disabled={quotaBusy} />
              </Field>
              <Field label="Max agents" optional hint="0 or blank = unlimited.">
                <input className="text-input" inputMode="numeric" value={maxAgents} onChange={(event) => setMaxAgents(event.target.value)} placeholder="0 (unlimited)" disabled={quotaBusy} />
              </Field>
            </div>
            <div className="row wrap">
              <Button variant="primary" onClick={() => void saveQuota()} disabled={quotaBusy}>
                {quotaBusy ? "Saving…" : "Save budget & quotas"}
              </Button>
              <span className="field-hint">Missing cost data stays unavailable; budgets are enforced separately by the server.</span>
            </div>
          </section>
        ) : null}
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
