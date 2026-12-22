// frontend/src/components/packages/PackageReport.tsx — what a package is and what it
// needs here, as the server reported it on inspection or for a Library entry.
import { describePackageTrigger, type ConnectorRequirement, type PackageEvents, type PackageSummary, type RoleRequirement } from "../../lib/package-api";
import { Notice } from "../endpoints/ui";
import { Fact } from "./PackageDialog";


const kib = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`);

export function EventDeclarations({ events }: { events?: PackageEvents | null }) {
  if (events === null) return <Fact label="Events">The event declarations could not be read.</Fact>;
  if (!events || (!events.publishes.length && !events.subscribes.length)) return null;
  return (
    <Fact label="Events">
      {events.publishes.map(p => <div key={p.name}>Publishes {p.name} v{p.version}</div>)}
      {events.subscribes.map(s => <div key={"alias:" + s.alias}>Subscribes to {s.event} v{s.version} as {s.alias}</div>)}
      <div>Subscription bindings and approvals stay on the source installation.</div>
    </Fact>
  );
}

export function PackageReport({ summary, roles, connectors, notices }: {
  summary: PackageSummary;
  roles: RoleRequirement[];
  connectors: ConnectorRequirement[];
  notices: string[];
}) {
  return (
    <div className="space-y-3">
      <dl className="space-y-1">
        <Fact label="Package">{summary.name} <span className="font-mono text-[#9AA6B2]">{summary.id}</span> {summary.version}</Fact>
        <Fact label="Source">{summary.fileCount} {summary.fileCount === 1 ? "file" : "files"}, {kib(summary.sourceBytes)}{summary.hasUi ? ", with a UI" : ", Logic only"}</Fact>
        <Fact label="Suggested trigger"><span className="font-mono">{describePackageTrigger(summary.trigger)}</span></Fact>
        <Fact label="Project API">
          {summary.declaresApi
            ? <>Declares {summary.apiRoutes.map((route) => <span key={route} className="mr-1 font-mono">{route}</span>)}. It stays unpublished here.</>
            : "None"}
        </Fact>
        <EventDeclarations events={summary.events} />
        <Fact label="Connectors">
          {connectors.length === 0 ? "None" : (
            <ul>
              {connectors.map((connector) => (
                <li key={connector.id}>
                  <span className="font-mono">{connector.id}</span>: {connector.known ? `built in, ${connector.enabledInstances} enabled here` : "not available on this installation"}
                </li>
              ))}
            </ul>
          )}
        </Fact>
        <Fact label="Device roles">
          {roles.length === 0 ? "None" : (
            <ul>
              {roles.map((role) => (
                <li key={role.name}>
                  <span className="font-mono">{role.name}</span> ({role.optional ? "optional" : "required"}
                  {role.deviceType ? `, ${role.deviceType}` : ""}{role.capabilities.length ? `, ${role.capabilities.join(", ")}` : ""}):{" "}
                  {role.candidateCount === 0 ? "no suitable device here" : `${role.candidateCount} suitable ${role.candidateCount === 1 ? "device" : "devices"} here`}
                </li>
              ))}
            </ul>
          )}
        </Fact>
      </dl>
      {notices.length > 0 && (
        <Notice tone="info">
          <ul className="list-disc space-y-0.5 pl-4">{notices.map((notice) => <li key={notice}>{notice}</li>)}</ul>
        </Notice>
      )}
    </div>
  );
}
