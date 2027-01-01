# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is the Romano Lab website (romanolab.org), built with Astro 5 and Tailwind CSS 4. It's a static site showcasing research, people, publications, and contact information for the Romano Lab at University of Pennsylvania.

## Development Commands

| Command | Purpose |
|---------|---------|
| `npm install` | Install dependencies |
| `npm run dev` | Start development server at localhost:4321 |
| `npm run build` | Build production site to ./dist/ |
| `npm run preview` | Preview production build locally |
| `npm run astro ...` | Run Astro CLI commands |

## Architecture

### Tech Stack
- **Astro 5** - Static site generator with component-based architecture
- **Tailwind CSS 4** - Styling framework via Vite plugin
- **MDX** - Markdown with JSX support for content
- **TypeScript** - Strict configuration extending astro/tsconfigs/strict

### Directory Structure
```
src/
├── components/     # Reusable Astro components
├── layouts/        # Page layout templates (Layout.astro)
├── pages/          # Route-based pages (index, people, research, etc.)
├── data/           # JSON data files (people.json, publications.json, research.json)
├── styles/         # Global CSS (global.css with Tailwind)
├── assets/         # Static assets
└── _includes/      # Include files
```

### Key Components
- **Layout.astro** - Main layout with navigation, includes responsive mobile menu
- **Welcome.astro** - Homepage welcome component
- **Data-driven pages** - People, publications, and research pages consume JSON data files

### Content Management
The site uses JSON files in `src/data/` for content:
- `people.json` - Lab members and affiliations
- `publications.json` - Research publications
- `research.json` - Research areas and funding information

### Styling
- Follows the Romano Lab style guide v1.0 (source: romanolab/romanolab-style)
- `src/styles/romanolab-colors.css` and the logo, icon and font files in `public/` are unmodified copies from that repo; update them there first
- `src/styles/global.css` maps the brand colors to theme variables: white pages with Penn Blue header, hero and footer. `--rl-cat-*`, `--rl-seq-*` and `--rl-div-*` are for figures only
- Self-hosted CMU fonts: Demi Condensed 600 for h1, Sans Serif 700 for headings, 500 for text (no other weights)
- The PSOM logo and footer links follow the [PSOM web standards](https://www.med.upenn.edu/logo-branding-guidelines/web-design-standards.html). Keep the lab logo smaller than and apart from the PSOM logo, and never edit the PSOM logo
- The footer copyright line is the lab's own (style guide page 8), chosen over the PSOM Trustees line by the lab PI
- Mobile-responsive navigation with hamburger menu

### Configuration
- Site URL configured as 'https://romanolab.org' in astro.config.mjs
- Static output with sitemap generation
- TypeScript with strict configuration