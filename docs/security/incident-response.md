# Storefront incident controls

The API assigns an independent request reference. Support can ask for this reference and an approximate time without collecting a screenshot, order, email address or access token. The reference will match retained evidence only for selected events. A shared network or device is insufficient evidence of a person's identity.

The operator uses the database's existing authorized connection. There is no HTTP route for changing policy. Responders should record an opaque case number, review the evidence, preview the narrowest action, verify the live revision, and read back the resulting scope and expiry. An uncertain write requires reconciliation against status and the change receipts before further action.

- A hold on one verified account lasts up to 24 hours. A device hold follows the paired device and the browser tokens it issued. Browser sessions that belong to other devices can continue.
- A source hold uses a daily network tag. It expires after at most one hour and always by UTC midnight. Check the effective expiry. Network tags can represent many users.
- Administrative access, device traffic, uploads, order routes and sign-in routes can be paused separately. A changes hold stops writes and sign-in routes. A private hold permits only anonymous catalogue reads within the covered API.
- The API still handles health checks, logouts and the exact Stripe callback. The callback retains its existing signature checks. Existing rate limits and other access controls still apply.
- Changes affect new requests. Already accepted work, in-flight responses and external services need separate reconciliation. A temporary hold does not replace provider credential rotation.

The primary control record includes an opaque, service-local tagging key. Keep this record and any database backups restricted. Never export the record for triage. The web process uses it internally and operators read a projection that omits the key. Each change uses a revision check, a server clock check and majority acknowledgment. One atomic extension can move a deadline forward without a release gap. The latest 128 change receipts stay in that record.

Authentication failures, rate limits, interruptions, selected verified access events and service errors produce small five-minute aggregates. Administrator activity and holds have reserved space. The database retains up to 4,096 slots with a seven-day TTL. Sampling, collisions, writes lost during outages and MongoDB's asynchronous TTL cleanup mean this is a triage aid. Use provider audit logs for corroboration. No payload, header, query, customer identifier, IP address or secret belongs in an aggregate. Incident write failures never retry a customer operation.

If the policy cannot be read in time, the API refuses private work. The public catalogue exception requires a GET or HEAD without cookies or authorization. Existing middleware, including product availability and payment checks, still runs. Keep the trusted proxy setting aligned with the deployment before using source holds.

## Verification

Run the normal repository checks. The incident tests also accept an isolated loopback MongoDB port via INCIDENT_TEST_PORT. They create a disposable fixture with synthetic identities. Never point test processes at production. Check the served health and catalogue references, then read policy status without applying a hold. Use a separate, isolated database for drills that change policy.
