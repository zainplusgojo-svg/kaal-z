export interface ProjectTemplate {
  id: string;
  label: string;
  description: string;
  prompt: string;
}

export const PROJECT_TEMPLATES: ProjectTemplate[] = [
  {
    id: 'bakery',
    label: 'Bakery Website',
    description: 'Warm artisan bakery storefront with menu, prices, hours, and working cart/order modal.',
    prompt:
      'Build a website for my bakery "Hearth & Crumb" with an interactive menu (croissants, sourdough, espresso) with prices, opening hours, customer reviews, and an interactive order basket drawer. Multi-file project with index.html, css/app.css, and js/app.js.',
  },
  {
    id: 'snake-game',
    label: 'Playable Snake Game',
    description: 'Self-contained HTML5 canvas Snake game with score, speed levels, pause, and game-over restart.',
    prompt:
      'Build a playable arcade Snake game in one single-file index.html using HTML5 canvas, arrow keys and on-screen touch controls, live score and high score, pause/resume, and restart on game over.',
  },
  {
    id: 'saas-dashboard',
    label: 'Analytics Dashboard',
    description: 'Clean multi-file SaaS dashboard with interactive filters, KPI cards, and sortable table.',
    prompt:
      'Create a multi-file SaaS revenue analytics dashboard with index.html, css/app.css, js/app.js, and icons/logo.svg featuring date range filtering, interactive SVG chart, KPI metrics, and sortable customer invoices table.',
  },
  {
    id: 'portfolio',
    label: 'Creator Portfolio',
    description: 'Responsive portfolio site with project filter tabs, case study modal, and contact form validation.',
    prompt:
      'Create a personal product designer portfolio website (multi-file: index.html, css/app.css, js/app.js) with dark/light toggle, filterable project grid, modal detail view, and validated contact form.',
  },
];
