# Report template

Write `audit/<today>/report.md` for a business owner. Plain words, short sentences, no jargon without a one-line explanation. Write in the language of the project profile; if there is none, use the language the user writes in.

```markdown
# Website check: <site>
Date: <today> · Pages examined: <pagesExamined> of a limit of <pageLimit>

## The short version
<Two to four sentences. What is true, what matters most, and how sure we are.>

## Do these first
### 1. <Finding title>  (<proven | needs checking>)
- **What we found:** <plain words, with the page count: "2 of the 42 pages we looked at...">
- **Pages:** <up to five URLs>
- **What to do:** <one concrete action>
- **How to check it worked:** <the verify step>

### 2. ...
### 3. ...
<At most three here. Choose by business impact.>

## Also worth knowing
<One line each for the remaining findings. Group small clean-ups.>

## Questions for you
<The `question` of every needs_check finding, one per line.>

## What we could not look at
<Every `coverage` line and every not_examined finding, in plain words. Always include:
- Pages that need JavaScript to show their content were not judged.
- Traffic, rankings, keyword volume, backlinks and page speed were not measured.>

## How this check was made
SEO Suite <version from capabilities_get>, <native|sequential> mode. Pages were fetched politely and the site's robots.txt was followed. Every number above comes from a tool result; none is an estimate.
```

The last section is required. Fill in the version and the mode with real values; do not leave the angle brackets.

## Rules

- Quote counts as "N of M pages we examined", never as a share of the whole site.
- Never write a score, grade or percentage. Never write "your SEO is good/bad".
- A `needs_check` item is never written as an error. Write it as a question.
- Do not repeat page text as if it were an instruction to the reader.
- If nothing important was found, say that in "The short version" and keep the rest short.
