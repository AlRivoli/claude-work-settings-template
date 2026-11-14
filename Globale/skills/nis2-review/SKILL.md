---
name: nis2-review
description: NIS2 and GDPR compliance review of a change, feature, endpoint, data flow, or dependency. Use whenever a change touches personal data (PII), data retention, consent, logging of security events, access control, backups, third-party processors, or when the user asks for a privacy/NIS2/GDPR/compliance review. Complements the built-in /security-review (which covers generic vulnerability classes).
---

# NIS2 / GDPR compliance review

This is a COMPLIANCE pass, not a generic security scan. Assume the built-in /security-review
already covered injection, XSS, secrets handling, and common OWASP issues. Here, focus on the
regulatory obligations those tools don't model. Treat this component as belonging to an
important/essential entity (NIS2) that processes personal data (GDPR).

## GDPR checklist
- Data minimization: every personal field in the change is justified. Flag any PII collected "just in case" or not actually used.
- Lawful basis & consent: personal processing has a documented basis; no tracking/cookies/analytics before consent where required.
- Data subject rights: the change keeps access, export/portability, rectification, and erasure workable. New PII must be reachable by existing export/delete flows — flag orphaned personal data.
- PII never leaks into: logs, error messages/stack traces, URLs/query strings, analytics, cache keys, or third-party calls. Logs record ACCESS to personal data, never the data itself.
- Retention: new personal data has a defined retention/expiry; nothing kept indefinitely by default.
- Encryption: PII encrypted in transit and at rest; sensitive fields not stored in plaintext.
- Processors & transfers: any new third-party/dependency that receives personal data is a known processor with a basis; flag cross-border transfers outside the EEA without safeguards.

## NIS2 checklist
- Secure-by-design & secure defaults: deny by default, least privilege, no risky defaults introduced.
- Access control: strong authN, MFA on privileged/admin access, authorization checked per resource.
- Supply chain: new/updated dependencies are pinned, from a trusted source, and free of known CVEs; flag unvetted or unmaintained packages.
- Detection & logging: security-relevant events are logged for detectability — auth/authz failures, privilege changes, config changes, access to sensitive data. Enough to reconstruct an incident, without logging the sensitive data itself.
- Incident readiness: the change is documented enough to support incident handling — what changed, why, blast radius, and rollback. Flag changes that reduce observability.
- Resilience & continuity: backups/restore paths not broken by schema/data changes; no single point of failure introduced without note.
- Patching/maintainability: nothing that blocks timely patching (e.g. forked/frozen dependencies).

## Output
- Findings grouped by severity: CRITICAL / HIGH / MEDIUM / LOW.
- Each finding: the concrete risk, the specific fix, and which obligation it maps to (GDPR art. area or NIS2 measure — in plain terms, no need to cite article numbers precisely).
- End with RESIDUAL RISK: what remains if any finding is not addressed, so the decision is explicit and documented.
- If the change is compliant, say so briefly rather than inventing findings.