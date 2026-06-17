import express from "express";
import { Client } from "ssh2";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const port = process.env.PORT || 3000;

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

function validateConnection(body) {
  const host = String(body.host || "").trim();
  const username = String(body.username || "").trim();
  const password = String(body.password || "");
  const privateKey = String(body.privateKey || "").trim();
  const aiMetricsUrl = String(body.aiMetricsUrl || "").trim();
  const portValue = Number(body.port || 22);

  if (!host) return { error: "Enter the server IP or host." };
  if (!username) return { error: "Enter the SFTP username." };
  if (!password && !privateKey) return { error: "Enter a password or private key." };
  if (!Number.isInteger(portValue) || portValue < 1 || portValue > 65535) {
    return { error: "Port must be a number from 1 to 65535." };
  }
  if (aiMetricsUrl && !/^https?:\/\/[^\s'"]+$/i.test(aiMetricsUrl)) {
    return { error: "AI metrics URL must start with http:// or https:// and cannot contain spaces or quotes." };
  }

  return {
    config: {
      host,
      port: portValue,
      username,
      password: password || undefined,
      privateKey: privateKey || undefined,
      readyTimeout: 10000,
      keepaliveInterval: 10000
    },
    aiMetricsUrl
  };
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function runSshCommand(config, command) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let stdout = "";
    let stderr = "";

    conn
      .on("ready", () => {
        conn.sftp((sftpErr, sftp) => {
          if (sftpErr) {
            conn.end();
            reject(sftpErr);
            return;
          }

          sftp.end();
          conn.exec(command, (err, stream) => {
            if (err) {
              conn.end();
              reject(err);
              return;
            }

            stream
              .on("close", (code) => {
                conn.end();
                if (code !== 0 && !stdout.trim()) {
                  reject(new Error(stderr.trim() || `Command failed: exit ${code}`));
                  return;
                }
                resolve(stdout.trim());
              })
              .on("data", (data) => {
                stdout += data.toString();
              })
              .stderr.on("data", (data) => {
                stderr += data.toString();
              });
          });
        });
      })
      .on("error", reject)
      .connect(config);
  });
}

function parsePrometheus(raw) {
  const series = [];

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const match = trimmed.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/i);
    if (!match) continue;

    const labels = {};
    if (match[2]) {
      for (const labelMatch of match[2].matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="([^"]*)"/g)) {
        labels[labelMatch[1]] = labelMatch[2];
      }
    }

    series.push({
      name: match[1],
      labels,
      value: Number(match[3])
    });
  }

  return series;
}

function sumSeries(series, predicate) {
  return series.filter(predicate).reduce((total, item) => total + item.value, 0);
}

function firstSeriesValue(series, predicate) {
  const item = series.find(predicate);
  return item ? item.value : null;
}

function averageFromSumCount(series, text) {
  const sum = sumSeries(series, (item) => item.name.includes(text) && item.name.endsWith("_sum"));
  const count = sumSeries(series, (item) => item.name.includes(text) && item.name.endsWith("_count"));
  return count > 0 ? sum / count : null;
}

function modelName(labels) {
  return labels.model_name || labels.model || labels.served_model_name || labels.name || "unknown";
}

function addModelCounter(models, model, key, value) {
  if (!models.has(model)) {
    models.set(model, { model, inputTokensTotal: 0, outputTokensTotal: 0 });
  }
  models.get(model)[key] += value;
}

function parseAiMetrics(raw) {
  if (!raw || !raw.trim()) {
    return { available: false, note: "No metrics endpoint configured or no metrics data returned." };
  }

  const series = parsePrometheus(raw);
  if (!series.length) {
    return { available: false, note: "Metrics endpoint returned data, but no Prometheus metrics were parsed." };
  }

  const inputTokenSeries = (item) =>
    /prompt.*tokens.*total|input.*tokens.*total|prompt_tokens_total|request_input_length_sum/i.test(item.name);
  const outputTokenSeries = (item) =>
    /generation.*tokens.*total|output.*tokens.*total|generated.*tokens.*total|request_generated_tokens_sum/i.test(item.name);
  const kvCacheSeries = (item) => /gpu.*cache.*usage|kv.*cache.*usage|cache_usage_perc/i.test(item.name);
  const runningSeries = (item) => /requests_running|num_requests_running|running_requests/i.test(item.name);
  const waitingSeries = (item) => /requests_waiting|num_requests_waiting|waiting_requests|queue_size/i.test(item.name);

  const ttftSeconds =
    averageFromSumCount(series, "time_to_first_token") ??
    averageFromSumCount(series, "ttft") ??
    firstSeriesValue(series, (item) => /time_to_first_token|ttft/i.test(item.name) && !/_bucket$/.test(item.name));

  const inputTokensTotal = sumSeries(series, inputTokenSeries);
  const outputTokensTotal = sumSeries(series, outputTokenSeries);
  const models = new Map();

  for (const item of series) {
    if (inputTokenSeries(item)) {
      addModelCounter(models, modelName(item.labels), "inputTokensTotal", item.value);
    }
    if (outputTokenSeries(item)) {
      addModelCounter(models, modelName(item.labels), "outputTokensTotal", item.value);
    }
  }

  return {
    available: true,
    ttftMs: ttftSeconds === null ? null : ttftSeconds * 1000,
    inputTokensTotal,
    outputTokensTotal,
    totalTokens: inputTokensTotal + outputTokensTotal,
    kvCacheUsagePercent: firstSeriesValue(series, kvCacheSeries),
    runningRequests: firstSeriesValue(series, runningSeries),
    waitingRequests: firstSeriesValue(series, waitingSeries),
    modelCounters: Array.from(models.values()).sort((a, b) => a.model.localeCompare(b.model)),
    metricCount: series.length
  };
}

function emptyAiMetrics(note) {
  return {
    available: false,
    note,
    ttftMs: null,
    inputTokensTotal: 0,
    outputTokensTotal: 0,
    totalTokens: 0,
    kvCacheUsagePercent: null,
    runningRequests: null,
    waitingRequests: null,
    modelCounters: [],
    metricCount: 0
  };
}

function safeParseAiMetrics(raw) {
  try {
    return { ...emptyAiMetrics("AI metrics are unavailable."), ...parseAiMetrics(raw) };
  } catch (error) {
    return emptyAiMetrics(`AI metrics parse failed: ${error.message}`);
  }
}

function extractAiMetricsRaw(raw) {
  const start = raw.indexOf("AI_METRICS_START");
  const end = raw.indexOf("AI_METRICS_END");
  if (start === -1 || end === -1 || end <= start) return "";
  return raw.slice(start + "AI_METRICS_START".length, end).trim();
}

function parseMetrics(raw) {
  const systemRaw = raw.split("AI_METRICS_START")[0];
  const lines = systemRaw.split("\n").map((line) => line.trim());
  const data = Object.fromEntries(
    lines
      .filter((line) => line.includes("="))
      .map((line) => {
        const [key, ...value] = line.split("=");
        return [key, value.join("=")];
      })
  );
  const gpus = lines
    .filter((line) => line.startsWith("GPU|"))
    .map((line) => {
      const [, index, name, utilizationPercent, vramUsedMb, vramTotalMb, vramPercent, temperatureC] = line.split("|");
      return {
        index: Number(index),
        name: name || "",
        utilizationPercent: Number(utilizationPercent || 0),
        vramUsedMb: Number(vramUsedMb || 0),
        vramTotalMb: Number(vramTotalMb || 0),
        vramPercent: Number(vramPercent || 0),
        temperatureC: Number(temperatureC || 0)
      };
    });
  const totalVramUsedMb = gpus.reduce((total, gpu) => total + gpu.vramUsedMb, 0);
  const totalVramTotalMb = gpus.reduce((total, gpu) => total + gpu.vramTotalMb, 0);
  const totalVramPercent = totalVramTotalMb > 0 ? (totalVramUsedMb / totalVramTotalMb) * 100 : 0;
  const averageGpuUtilization =
    gpus.length > 0 ? gpus.reduce((total, gpu) => total + gpu.utilizationPercent, 0) / gpus.length : 0;
  const legacyGpu = gpus[0] || null;

  return {
    hostname: data.HOSTNAME || "unknown",
    kernel: data.KERNEL || "",
    uptime: data.UPTIME || "",
    loadAverage: data.LOAD_AVG || "",
    cpuUsage: Number(data.CPU_USAGE || 0),
    memory: {
      totalMb: Number(data.MEM_TOTAL || 0),
      usedMb: Number(data.MEM_USED || 0),
      percent: Number(data.MEM_PERCENT || 0)
    },
    disk: {
      used: data.DISK_USED || "",
      total: data.DISK_TOTAL || "",
      percent: Number(String(data.DISK_PERCENT || "0").replace("%", ""))
    },
    gpu: legacyGpu
      ? {
          summary: gpus.map((gpu) => `${gpu.index}: ${gpu.name}`).join("; "),
          name: legacyGpu.name,
          utilizationPercent: averageGpuUtilization,
          vramUsedMb: totalVramUsedMb,
          vramTotalMb: totalVramTotalMb,
          vramPercent: totalVramPercent,
          temperatureC: legacyGpu.temperatureC
        }
      : {
          summary: data.GPU || "",
          name: data.GPU_NAME || "",
          utilizationPercent: Number(data.GPU_UTIL || 0),
          vramUsedMb: Number(data.GPU_MEM_USED || 0),
          vramTotalMb: Number(data.GPU_MEM_TOTAL || 0),
          vramPercent: Number(data.GPU_MEM_PERCENT || 0),
          temperatureC: Number(data.GPU_TEMP || 0)
        },
    gpus,
    ai: safeParseAiMetrics(extractAiMetricsRaw(raw)),
    processes: lines
      .filter((line) => line.startsWith("PROC|"))
      .map((line) => {
        const [, pid, cpu, mem, command] = line.split("|");
        return { pid, cpu: Number(cpu), mem: Number(mem), command };
      })
  };
}

function buildMonitorCommand(aiMetricsUrl) {
  const aiMetricsBlock = aiMetricsUrl
    ? `
echo "AI_METRICS_START"
if command -v curl >/dev/null 2>&1; then
  curl -fsS --max-time 5 ${shellQuote(aiMetricsUrl)} 2>/dev/null || true
elif command -v wget >/dev/null 2>&1; then
  wget -qO- --timeout=5 ${shellQuote(aiMetricsUrl)} 2>/dev/null || true
fi
echo "AI_METRICS_END"
`
    : `
echo "AI_METRICS_START"
echo "AI_METRICS_END"
`;

  return String.raw`
echo "HOSTNAME=$(hostname)"
echo "KERNEL=$(uname -sr)"
echo "UPTIME=$(uptime -p 2>/dev/null || uptime)"
echo "LOAD_AVG=$(cat /proc/loadavg 2>/dev/null | awk '{print $1" "$2" "$3}')"
CPU_IDLE=$(top -bn1 | awk '/Cpu\(s\)|%Cpu/ {print $8; exit}')
if [ -z "$CPU_IDLE" ]; then CPU_IDLE=0; fi
echo "CPU_USAGE=$(awk "BEGIN {printf \"%.1f\", 100 - $CPU_IDLE}")"
free -m | awk '/Mem:/ {printf "MEM_TOTAL=%s\nMEM_USED=%s\nMEM_PERCENT=%.1f\n", $2, $3, ($3/$2)*100}'
df -h / | awk 'NR==2 {print "DISK_USED="$3"\nDISK_TOTAL="$2"\nDISK_PERCENT="$5}'
if command -v nvidia-smi >/dev/null 2>&1; then
  echo "GPU=NVIDIA GPU data available"
  nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits | awk -F, '{for (i=1; i<=6; i++) gsub(/^ +| +$/, "", $i); percent=($5>0 ? ($4/$5)*100 : 0); printf "GPU|%s|%s|%s|%s|%s|%.1f|%s\n", $1, $2, $3, $4, $5, percent, $6}'
else
  echo "GPU="
fi
ps -eo pid,pcpu,pmem,comm --sort=-pcpu | awk 'NR>1 && NR<=6 {printf "PROC|%s|%s|%s|%s\n", $1, $2, $3, $4}'
${aiMetricsBlock}
`;
}

app.post("/api/monitor", async (req, res) => {
  const validation = validateConnection(req.body);
  if (validation.error) {
    res.status(400).json({ error: validation.error });
    return;
  }

  try {
    const raw = await runSshCommand(validation.config, buildMonitorCommand(validation.aiMetricsUrl));
    res.json({ checkedAt: new Date().toISOString(), metrics: parseMetrics(raw), raw });
  } catch (error) {
    res.status(502).json({
      error: "Could not connect to the server or load monitoring data.",
      detail: error.message
    });
  }
});

app.listen(port, () => {
  console.log(`AI server SFTP monitor running at http://localhost:${port}`);
});
