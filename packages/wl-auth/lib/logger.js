// Every line goes to stdout as JSON (Dozzle, logs.joed.dev). With OTEL_EXPORTER_OTLP_ENDPOINT set it is also
// sent to the OpenTelemetry Collector, which keeps it in Loki for 14 days: Grafana → Explore → Loki,
// {service_name="wl-auth"}. Sent as plain OTLP/HTTP JSON, so there is no SDK to load.

const SEVERITY = { info: 9, warn: 13, error: 17 };

function otlpBody(entry, serviceName) {
  const { ts, level, message, ...fields } = entry;
  const attributes = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => ({
      key,
      value: { stringValue: typeof value === "object" ? JSON.stringify(value) : String(value) },
    }));
  return {
    resourceLogs: [{
      resource: { attributes: [{ key: "service.name", value: { stringValue: serviceName } }] },
      scopeLogs: [{
        logRecords: [{
          timeUnixNano: `${Date.parse(ts)}000000`,
          severityNumber: SEVERITY[level],
          severityText: level.toUpperCase(),
          body: { stringValue: message },
          attributes,
        }],
      }],
    }],
  };
}

let exportFailing = false;

/** Fire and forget: a collector that is down must never slow or break a request. */
function exportEntry(entry) {
  const endpoint = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "").replace(/\/$/, "");
  if (!endpoint) return;
  fetch(`${endpoint}/v1/logs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(otlpBody(entry, process.env.OTEL_SERVICE_NAME || "wl-auth")),
    signal: AbortSignal.timeout(3000),
  })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      exportFailing = false;
    })
    .catch((error) => {
      // Say so once per outage, on stdout only.
      if (!exportFailing) {
        console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", message: "otlp_export_failed", error: error.message }));
      }
      exportFailing = true;
    });
}

function logEvent(level, message, fields = {}) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    message,
    ...fields,
  };
  const line = JSON.stringify(entry);
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
  exportEntry(entry);
}

module.exports = {
  info: (message, fields) => logEvent("info", message, fields),
  warn: (message, fields) => logEvent("warn", message, fields),
  error: (message, fields) => logEvent("error", message, fields),
};
