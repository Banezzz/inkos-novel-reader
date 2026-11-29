-- Progress of the separate intimacy-expansion pass, shown as one line on the book page.
-- JSON text written by the local sync from books/<id>/intimacy-status.json; '' when the book has none.
ALTER TABLE books ADD COLUMN intimacy_status TEXT NOT NULL DEFAULT '';
