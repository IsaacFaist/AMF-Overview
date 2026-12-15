# AMF Overview

Back-office web app for AMF: wheel batch tracking, customers and lifetime
value, wheel-stand parts inventory, and employee hours and pay.

- **Hosting:** GitHub Pages: `https://isaacfaist.github.io/AMF-Overview/`.
  Every push to `main` deploys it (`.github/workflows/pages.yml`).
- **Data and logins:** Supabase (free tier is plenty).

## One-time setup (about 10 minutes)

1. Create a free account at supabase.com and a new project. Pick any
   name and a database password, and save that password somewhere safe.
2. In the project, open **SQL Editor**, paste all of `supabase-setup.sql`,
   and click **Run**.
3. Open **Project Settings > API**. Copy the **Project URL** and the
   **anon public** key into `config.js`. Never use the `service_role` key.
4. Open **Authentication > URL Configuration**. Set **Site URL** to the
   app's address (the link above), and add it under
   **Redirect URLs** too. This makes confirmation and password-reset
   emails link back to the app.
5. Deploy (push to `main`), open the app, and **create your account
   first**. The first account to sign up becomes the owner (admin).

## Employees

1. An employee opens the app and taps **Create an account** with their
   name, email and a password.
2. Their request appears on your **Employees** page. Match them to an
   existing employee or add them as new, then approve.
3. From then on they only see **My hours**: their hours, a form to log
   more, and their hourly rate greyed out. They can delete their own
   entries from the last 7 days.

The database itself enforces this (row-level security in
`supabase-setup.sql`), so employees can't reach customer, inventory or pay
data even by calling the database directly.

## Sales pipeline

- **Stand orders**: each wheel stand a customer orders, with point of contact,
  value and amount paid, local pickup or shipping (with address), and a stage
  (Intent to buy for customers waiting on stock, then Ordered, Building, Ready, and Shipped or Picked up).
- **Upcoming jobs**: polishing work a customer has asked about but hasn't
  dropped off yet: job description, timeframe, value, amount paid, and lead heat
  (Hot = very likely, Warm = interested, Cold = long shot). **Wheels dropped
  off** checks the job in as a batch and marks it booked.
- The Overview shows the pipeline total and separate totals for upcoming stands
  and upcoming polishing (open orders and open jobs only).

## Supplier orders

- **Supplier orders**: enter what you order; **Receive** adds it to stock.
- The Inventory page's "On order" column comes from these, so you never edit it by hand.
- Stand fabrication is done in house. Earlier outside-fabrication records (the
  `fab` and `alexpay` collections) stay in the database and in backups, but the
  app no longer shows them. Alex is on the Employees page, carrying the $75
  that was still owed to him.

## Assistant (optional)

The **Assistant** button (owner only) takes a quick summary like "ordered
4 pins and 14 ft of 2in tube, paid Jace $200" and proposes the changes.
Nothing is saved until you tick them and tap **Apply**. It runs as a
Supabase Edge Function that calls Claude; the API key stays in Supabase.

1. Get an API key at console.anthropic.com (API keys). Usage is billed
   there. It uses Claude Haiku 5.5, about a tenth of a cent per summary.
   To use a different model, add a secret `ASSISTANT_MODEL` (for example
   `claude-sonnet-5-5`).
   If the key isn't scoped to a workspace, also add `ANTHROPIC_WORKSPACE_ID`
   (the `wrkspc_...` ID from console.anthropic.com > Settings > Workspaces).
2. Supabase dashboard > **Edge Functions > Secrets**: add
   `ANTHROPIC_API_KEY` with that key.
3. **Edge Functions > Deploy a new function > Via editor**: name it
   `assistant`, paste `supabase/functions/assistant/index.ts`, deploy.
4. Open the function's **Details** and turn **Verify JWT** off. The
   function checks for itself that the caller is signed in as the owner.

## Files

- `index.html`: the app.
- `config.js`: Supabase URL and anon key (public by design).
- `supabase-setup.sql`: tables, access rules and sign-up handling.
- `supabase/functions/assistant/`: the assistant's server code.
- `vendor/`: a pinned copy of supabase-js 2.119.2 (MIT licence), so the app
  doesn't depend on a CDN.
- `manifest.webmanifest`, `icon.svg`: lets phones add it to the home
  screen like an app.

## Backups

The Employees page has **Download a backup of all data** (JSON). Supabase's
free tier doesn't include automatic backups, so download one now and then.
