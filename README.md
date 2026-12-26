# Alfa Electronics

Offline business software for a PCB board repairing workshop in Pakistan.
Proper Urdu + English bilingual interface, built for technicians and counter
staff, including users who are not comfortable reading long English screens.

## What it does

- **PCB board repairing (main module):** board receive, barcode tag, stage
  workflow, fault library, board library, component readings and estimates
- **Service centre jobs:** complaints, field technician jobs, visit results
- **Sales:** air cooler sale, spare parts POS, invoices, installments
- **Customers:** customer records, warranty cards and warranty claims
- **Finance and staff:** daily ledger (roznamcha), expenses, staff and payouts
- **Login:** password or 4-digit PIN, owner and technician roles

## Design

- Runs fully offline on one computer, no internet or subscription needed
- Node.js (>= 18) with built-in SQLite, zero external dependencies
- Data is never hard-deleted (soft delete / archive), daily automatic backup
- CSV export for customers and PCB boards, so data is never locked in
- Numbered database migrations keep old data safe across updates

## Run

```
node server.js
```

Open http://localhost:8091 in the browser. First run asks you to create the
owner account (name, username, password, optional PIN).

## Tests

Run tests against a separate copy so real data is never touched:

```
ALFA_PORT=8099 node server.js
ALFA_PORT=8099 node tests/api.test.js
```

## License

MIT
