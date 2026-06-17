const form = document.querySelector("#connectForm");
const connectButton = document.querySelector("#connectButton");
const disconnectButton = document.querySelector("#disconnectButton");
const statusPill = document.querySelector("#statusPill");
const errorBox = document.querySelector("#errorBox");
const refreshNote = document.querySelector("#refreshNote");

const fields = {
  serverName: document.querySelector("#serverName"),
  cpuValue: document.querySelector("#cpuValue"),
  cpuMeter: document.querySelector("#cpuMeter"),
  memoryValue: document.querySelector("#memoryValue"),
  memoryDetail: document.querySelector("#memoryDetail"),
  memoryMeter: document.querySelector("#memoryMeter"),
  diskValue: document.querySelector("#diskValue"),
  diskDetail: document.querySelector("#diskDetail"),
  diskMeter: document.querySelector("#diskMeter"),
  loadValue: document.querySelector("#loadValue"),
  uptimeValue: document.querySelector("#uptimeValue"),
  ttftValue: document.querySelector("#ttftValue"),
  tokenSpeedValue: document.querySelector("#tokenSpeedValue"),
  totalTokensValue: document.querySelector("#totalTokensValue"),
  tokenDetail: document.querySelector("#tokenDetail"),
  kvCacheValue: document.querySelector("#kvCacheValue"),
  kvCacheMeter: document.querySelector("#kvCacheMeter"),
  requestQueueValue: document.querySelector("#requestQueueValue"),
  vramValue: document.querySelector("#vramValue"),
  vramDetail: document.querySelector("#vramDetail"),
  vramMeter: document.querySelector("#vramMeter"),
  gpuValue: document.querySelector("#gpuValue"),
  processTable: document.querySelector("#processTable"),
  modelTable: document.querySelector("#modelTable")
};

let refreshTimer = null;
let lastPayload = null;
let refreshSeconds = 10;
let previousAiSample = null;

function setStatus(text, state) {
  statusPill.textContent = text;
  statusPill.className = `status-pill ${state || ""}`.trim();
}

function setBusy(isBusy) {
  connectButton.disabled = isBusy;
  disconnectButton.disabled = isBusy || !lastPayload;
  connectButton.querySelector(".button-icon").textContent = isBusy ? "..." : "R";
}

function percent(value) {
  const next = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
  return `${next.toFixed(1)}%`;
}

function compactNumber(value) {
  if (!Number.isFinite(value)) return "--";
  return Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

function fixed(value, digits = 1) {
  return Number.isFinite(value) ? value.toFixed(digits) : "--";
}

function normalizeGpu(gpu) {
  if (typeof gpu === "string") {
    return {
      summary: gpu,
      name: "",
      utilizationPercent: 0,
      vramUsedMb: 0,
      vramTotalMb: 0,
      vramPercent: 0,
      temperatureC: 0
    };
  }

  return {
    summary: gpu?.summary || "",
    name: gpu?.name || "",
    utilizationPercent: Number(gpu?.utilizationPercent || 0),
    vramUsedMb: Number(gpu?.vramUsedMb || 0),
    vramTotalMb: Number(gpu?.vramTotalMb || 0),
    vramPercent: Number(gpu?.vramPercent || 0),
    temperatureC: Number(gpu?.temperatureC || 0)
  };
}

function normalizeGpus(gpus, aggregateGpu) {
  if (Array.isArray(gpus) && gpus.length) {
    return gpus.map((gpu, index) => ({
      index: Number.isFinite(gpu?.index) ? gpu.index : index,
      name: gpu?.name || "",
      utilizationPercent: Number(gpu?.utilizationPercent || 0),
      vramUsedMb: Number(gpu?.vramUsedMb || 0),
      vramTotalMb: Number(gpu?.vramTotalMb || 0),
      vramPercent: Number(gpu?.vramPercent || 0),
      temperatureC: Number(gpu?.temperatureC || 0)
    }));
  }

  return aggregateGpu.summary
    ? [
        {
          index: 0,
          name: aggregateGpu.name || aggregateGpu.summary,
          utilizationPercent: aggregateGpu.utilizationPercent,
          vramUsedMb: aggregateGpu.vramUsedMb,
          vramTotalMb: aggregateGpu.vramTotalMb,
          vramPercent: aggregateGpu.vramPercent,
          temperatureC: aggregateGpu.temperatureC
        }
      ]
    : [];
}

function normalizeAi(ai) {
  if (!ai) {
    return {
      available: false,
      note: "AI metrics are not included in this server response. Restart the monitor server with the latest code.",
      ttftMs: null,
      inputTokensTotal: 0,
      outputTokensTotal: 0,
      totalTokens: 0,
      kvCacheUsagePercent: null,
      runningRequests: null,
      waitingRequests: null,
      modelCounters: []
    };
  }

  return {
    available: Boolean(ai.available),
    note: ai.note || "AI metrics are unavailable.",
    ttftMs: Number.isFinite(ai.ttftMs) ? ai.ttftMs : null,
    inputTokensTotal: Number(ai.inputTokensTotal || 0),
    outputTokensTotal: Number(ai.outputTokensTotal || 0),
    totalTokens: Number(ai.totalTokens || 0),
    kvCacheUsagePercent: Number.isFinite(ai.kvCacheUsagePercent) ? ai.kvCacheUsagePercent : null,
    runningRequests: ai.runningRequests ?? null,
    waitingRequests: ai.waitingRequests ?? null,
    modelCounters: Array.isArray(ai.modelCounters) ? ai.modelCounters : []
  };
}

function normalizeMetrics(metrics) {
  const gpu = normalizeGpu(metrics.gpu);

  return {
    ...metrics,
    memory: metrics.memory || { totalMb: 0, usedMb: 0, percent: 0 },
    disk: metrics.disk || { used: "", total: "", percent: 0 },
    gpu,
    gpus: normalizeGpus(metrics.gpus, gpu),
    ai: normalizeAi(metrics.ai),
    processes: Array.isArray(metrics.processes) ? metrics.processes : []
  };
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function getRefreshSeconds(formData) {
  const seconds = Number(formData.get("refreshSeconds"));
  if (!Number.isFinite(seconds)) return 10;
  return Math.max(3, Math.min(3600, Math.round(seconds)));
}

function setRefreshNote(text) {
  refreshNote.textContent = text;
}

function scheduleAutoRefresh() {
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => refresh(), refreshSeconds * 1000);
  disconnectButton.disabled = false;
  setRefreshNote(`Connected. Auto-refreshing every ${refreshSeconds} seconds.`);
}

function resetMetrics() {
  fields.serverName.textContent = "Connection closed";
  fields.cpuValue.textContent = "--%";
  fields.cpuMeter.style.width = "0%";
  fields.memoryValue.textContent = "--%";
  fields.memoryDetail.textContent = "-- / -- MB";
  fields.memoryMeter.style.width = "0%";
  fields.diskValue.textContent = "--%";
  fields.diskDetail.textContent = "-- / --";
  fields.diskMeter.style.width = "0%";
  fields.loadValue.textContent = "--";
  fields.uptimeValue.textContent = "--";
  fields.ttftValue.textContent = "--";
  fields.tokenSpeedValue.textContent = "--";
  fields.totalTokensValue.textContent = "--";
  fields.tokenDetail.textContent = "in -- / out --";
  fields.kvCacheValue.textContent = "--%";
  fields.kvCacheMeter.style.width = "0%";
  fields.requestQueueValue.textContent = "running -- / waiting --";
  fields.vramValue.textContent = "--%";
  fields.vramDetail.textContent = "-- / -- MB";
  fields.vramMeter.style.width = "0%";
  fields.gpuValue.innerHTML = "Connect to a server to view GPU information.";
  fields.processTable.innerHTML = '<tr><td colspan="4">Connect to a server to view processes.</td></tr>';
  fields.modelTable.innerHTML = '<tr><td colspan="4">Connect with an AI metrics URL to view model throughput.</td></tr>';
  previousAiSample = null;
}

function disconnect() {
  clearInterval(refreshTimer);
  refreshTimer = null;
  lastPayload = null;
  errorBox.hidden = true;
  setStatus("Disconnected", "");
  setRefreshNote("Disconnected. Auto-refresh is stopped.");
  resetMetrics();
  setBusy(false);
}

function renderProcesses(processes) {
  if (!processes.length) {
    fields.processTable.innerHTML = '<tr><td colspan="4">No process data.</td></tr>';
    return;
  }

  fields.processTable.innerHTML = processes
    .map(
      (item) => `
        <tr>
          <td>${item.pid}</td>
          <td>${item.cpu.toFixed(1)}%</td>
          <td>${item.mem.toFixed(1)}%</td>
          <td title="${item.command}">${item.command}</td>
        </tr>
      `
    )
    .join("");
}

function modelKey(item) {
  return item.model || "unknown";
}

function calculateAiRates(ai, checkedAt) {
  const nextTime = new Date(checkedAt).getTime();
  const result = {
    outputTokensPerSecond: null,
    modelRates: new Map()
  };

  if (!previousAiSample || !ai.available) {
    previousAiSample = ai.available ? { checkedAt: nextTime, ai } : null;
    return result;
  }

  const seconds = Math.max(1, (nextTime - previousAiSample.checkedAt) / 1000);
  const outputDelta = ai.outputTokensTotal - previousAiSample.ai.outputTokensTotal;
  result.outputTokensPerSecond = outputDelta >= 0 ? outputDelta / seconds : null;

  const previousModels = new Map(previousAiSample.ai.modelCounters.map((item) => [modelKey(item), item]));
  for (const model of ai.modelCounters) {
    const previous = previousModels.get(modelKey(model));
    if (!previous) continue;
    const delta = model.outputTokensTotal - previous.outputTokensTotal;
    result.modelRates.set(modelKey(model), delta >= 0 ? delta / seconds : null);
  }

  previousAiSample = { checkedAt: nextTime, ai };
  return result;
}

function renderModels(ai, rates) {
  if (!ai.available) {
    fields.modelTable.innerHTML = `<tr><td colspan="4">${ai.note}</td></tr>`;
    return;
  }

  if (!ai.modelCounters.length) {
    fields.modelTable.innerHTML = '<tr><td colspan="4">No model token counters found in metrics.</td></tr>';
    return;
  }

  fields.modelTable.innerHTML = ai.modelCounters
    .map((item) => {
      const rate = rates.modelRates.get(modelKey(item));
      return `
        <tr>
          <td title="${item.model}">${item.model}</td>
          <td>${compactNumber(item.inputTokensTotal)}</td>
          <td>${compactNumber(item.outputTokensTotal)}</td>
          <td>${rate === null || rate === undefined ? "--" : fixed(rate, 2)}</td>
        </tr>
      `;
    })
    .join("");
}

function renderGpuList(gpus) {
  if (!gpus.length) {
    fields.gpuValue.innerHTML = "No NVIDIA GPU data detected, or nvidia-smi is unavailable.";
    return;
  }

  fields.gpuValue.innerHTML = `
    <div class="gpu-list">
      ${gpus
        .map(
          (gpu) => `
            <div class="gpu-item">
              <strong>GPU ${gpu.index}</strong>
              <span>${escapeHtml(gpu.name || "Unknown GPU")}</span>
              <small>util ${fixed(gpu.utilizationPercent, 1)}% / VRAM ${gpu.vramUsedMb} / ${gpu.vramTotalMb} MB (${fixed(gpu.vramPercent, 1)}%) / ${fixed(gpu.temperatureC, 0)}C</small>
            </div>
          `
        )
        .join("")}
    </div>
  `;
}

function renderAiMetrics(metrics, checkedAt) {
  const { ai, gpu } = metrics;
  const rates = calculateAiRates(ai, checkedAt);

  fields.ttftValue.textContent = ai.available && ai.ttftMs !== null ? `${fixed(ai.ttftMs, 0)} ms` : "--";
  fields.tokenSpeedValue.textContent =
    rates.outputTokensPerSecond === null ? "--" : `${fixed(rates.outputTokensPerSecond, 2)}/s`;
  fields.totalTokensValue.textContent = ai.available ? compactNumber(ai.totalTokens) : "--";
  fields.tokenDetail.textContent = ai.available
    ? `in ${compactNumber(ai.inputTokensTotal)} / out ${compactNumber(ai.outputTokensTotal)}`
    : "in -- / out --";
  fields.kvCacheValue.textContent = ai.available && ai.kvCacheUsagePercent !== null ? percent(ai.kvCacheUsagePercent) : "--%";
  fields.kvCacheMeter.style.width = ai.available && ai.kvCacheUsagePercent !== null ? percent(ai.kvCacheUsagePercent) : "0%";
  fields.requestQueueValue.textContent = ai.available
    ? `running ${ai.runningRequests ?? "--"} / waiting ${ai.waitingRequests ?? "--"}`
    : "running -- / waiting --";

  fields.vramValue.textContent = gpu.vramTotalMb ? percent(gpu.vramPercent) : "--%";
  fields.vramDetail.textContent = gpu.vramTotalMb
    ? `${gpu.vramUsedMb} / ${gpu.vramTotalMb} MB`
    : "-- / -- MB";
  fields.vramMeter.style.width = gpu.vramTotalMb ? percent(gpu.vramPercent) : "0%";
  renderModels(ai, rates);
}

function renderMetrics(payload) {
  const checkedAt = payload.checkedAt;
  const metrics = normalizeMetrics(payload.metrics || {});
  fields.serverName.textContent = `${metrics.hostname} / ${metrics.kernel}`;
  fields.cpuValue.textContent = percent(metrics.cpuUsage);
  fields.cpuMeter.style.width = percent(metrics.cpuUsage);
  fields.memoryValue.textContent = percent(metrics.memory.percent);
  fields.memoryDetail.textContent = `${metrics.memory.usedMb} / ${metrics.memory.totalMb} MB`;
  fields.memoryMeter.style.width = percent(metrics.memory.percent);
  fields.diskValue.textContent = percent(metrics.disk.percent);
  fields.diskDetail.textContent = `${metrics.disk.used} / ${metrics.disk.total}`;
  fields.diskMeter.style.width = percent(metrics.disk.percent);
  fields.loadValue.textContent = metrics.loadAverage || "--";
  fields.uptimeValue.textContent = metrics.uptime || new Date(checkedAt).toLocaleString();
  renderGpuList(metrics.gpus);
  renderProcesses(metrics.processes);
  renderAiMetrics(metrics, checkedAt);
}

function getPayload(formData) {
  return {
    host: formData.get("host"),
    port: formData.get("port"),
    username: formData.get("username"),
    password: formData.get("password"),
    privateKey: formData.get("privateKey"),
    aiMetricsUrl: formData.get("aiMetricsUrl")
  };
}

async function fetchMetrics(payload) {
  errorBox.hidden = true;
  setStatus("Connecting", "");
  setBusy(true);

  const response = await fetch("/api/monitor", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  const result = await response.json();
  if (!response.ok) {
    throw new Error(`${result.error}\n${result.detail || ""}`.trim());
  }

  lastPayload = payload;
  renderMetrics(result);
  setStatus("Normal", "ok");
  setRefreshNote(`Last updated ${new Date(result.checkedAt).toLocaleTimeString()}. Next refresh in ${refreshSeconds} seconds.`);
}

async function refresh(payload = lastPayload) {
  if (!payload) return false;

  try {
    await fetchMetrics(payload);
    return true;
  } catch (error) {
    setStatus("Error", "error");
    errorBox.textContent = error.message;
    errorBox.hidden = false;
    setRefreshNote(`Refresh failed. Retrying every ${refreshSeconds} seconds.`);
    return false;
  } finally {
    setBusy(false);
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearInterval(refreshTimer);

  const formData = new FormData(form);
  refreshSeconds = getRefreshSeconds(formData);
  document.querySelector("#refreshSeconds").value = refreshSeconds;

  const payload = getPayload(formData);
  const connected = await refresh(payload);
  if (connected) {
    scheduleAutoRefresh();
  }
});

disconnectButton.addEventListener("click", disconnect);
