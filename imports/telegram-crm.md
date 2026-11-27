# Project dossier: Telegram CRM (Ahmed99ab/telegram-crm)

Read-only summary written from the repository at commit 12a1d0f (27 Nov 2026). Sources are file paths in that repo.
The CRM's data (data/crm.db, the Telegram session) lives on the owner's Mac and is not in the repository; the engine never receives it.

## What it is
- A Mac desktop app that builds a database of the people in Telegram groups. It stays connected to Telegram and records everything live. (README.md)
- It records new messages, joins and leaves, online and last-seen changes, and name and username changes, and re-reads full member lists on a timer. (README.md)
- Stack: Python (app.py, web.py, tg.py, db.py), SQLite with FTS5 search (search.py), local web UI. (repository files)

## Analysis capabilities
- Every message is classified once when it is saved into msg_facts and msg_labels tables. (README.md)
- segments.py puts every person who posts into exactly one segment: breed seekers, cat owners, health worriers, want to adopt, rescuers and givers, lost and found, community chatter, sellers and competitors. (README.md)
- The Advisor shows per-segment size, activity, cities, busiest hours and real quotes, and compares groups. (README.md)
- Members in common across tracked groups are listed per group and per pair of groups. (README.md)
- cityloc.py works out each person's city from the wording of their own messages. (README.md)
- The Ask page answers questions offline from the local database (qa.py); an optional paid mode uses Claude with read-only SQL. (README.md)

## Limits stated by the project
- The app only sees groups the account is a member of, and only while the app is open. (README.md)
- Heavy scraping can get an account limited. Keep imports reasonable and don't use the account to mass-message people. (README.md)

## Relevance to research missions
- Aggregate, anonymised statistics (segment sizes, busiest hours, topics per group, overlap between groups) are useful evidence for choosing where and when an opt-in mechanism should run.
- Individual contact data must not be used for outreach (mission policy: data.collected_ids_outreach is forbidden). The engine should only ever ask for aggregates, and only through a future export the owner runs.
