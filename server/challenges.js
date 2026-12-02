// University challenges on the project board. Each one is written like SR&C's "Anyone, Anywhere"
// challenge: who you're helping, what holds them back, what a one-to-two-page response must cover,
// and how it's judged. The server keeps the database in step with this list when it starts, so
// editing this file is how the challenges change. Facts come from SR&C's own deck and site.
const COVER = [
  ['The person', 'Who exactly you’re helping'],
  ['The problem', 'What holds them back today'],
  ['The solution', 'What you’d build or start'],
  ['Why it works there', 'Connectivity, cost, power, language'],
  ['Sustainability & jobs', 'How it pays its way and provides jobs'],
  ['SR&C’s role', 'How SR&C could help launch it'],
];
const JUDGED = ['Real impact on a real person', 'Fit with local conditions', 'Sustainability and jobs', 'Feasibility for SR&C / Orchard Charities to support'];

module.exports = [
  {
    slug: 'anyone-anywhere', pillar: 'jobs', featured: true,
    title: 'The “Anyone, Anywhere” challenge',
    why: 'Pitch a social impact startup or small business that helps Solomon Islanders learn, earn or grow, right where they are.',
    details: {
      person: 'Any Solomon Islander you choose: a student in a village school, a mother selling at a market, a young man looking for his first job. Pick one real kind of person and describe them.',
      problem: 'Most people live far from Honiara, with little cash income, spotty phone data and power that comes and goes. Good ideas often fail because they assume a city, a bank account or a laptop.',
      constraints: ['AI/tech is welcome but not required.', 'If it uses tech, it has to work on a cheap phone with spotty data and power.', 'It should create local jobs or income, not depend on gifts forever.'],
      cover: COVER, judged: JUDGED,
      prizes: ['The top 3 teams each win a prize', 'Prizes could include Utah Jazz tickets (5th row), horse rides at Bridle Up Hope in Mapleton, tickets to the Ruth Theater, gift cards or cash', 'Option to receive support, funding or mentorship to keep building the idea'],
      deadline: 'Winners announced Friday, December 4',
    },
  },
  {
    slug: 'wash-upkeep', pillar: 'needs',
    title: 'Keep every WASH station working for years',
    why: 'SR&C has built more than 100 WASH stations (water tank, toilet, shower and sink) at family homes. How do families keep them working long after the crew leaves?',
    details: {
      person: 'A mother in a village outside Honiara whose family got a new WASH station: her children now wash and drink at home instead of carrying water.',
      problem: 'When a tap leaks, a gutter blocks or the tank gets dirty, there is no plumber nearby and parts are sold far away. A small fault can stop the whole station, and the family goes back to carrying water.',
      constraints: ['Most families have little cash income.', 'Parts and tools are mainly in Honiara.', 'Any instructions need to work for people who read little English (Pijin and pictures help).'],
      cover: COVER, judged: JUDGED,
    },
  },
  {
    slug: 'cafe-pilot', pillar: 'jobs', oldTitle: 'Business plan and forecast for the café / shave ice pilot',
    title: 'A business plan for the café and shave ice pilot',
    why: 'Pilot 1 is a small café and shave ice business that SR&C will own and staff with first-time workers. It needs a location outside the hotels and a forecast it can live with.',
    details: {
      person: 'A young woman on the SR&C café team who has never held a paid job before, learning to serve customers, handle cash and show up on time.',
      problem: 'Rent near the hotels is high, and the team doesn’t yet know which location, prices and menu will pay wages and rent. Rent quotes and a forecast are still in progress.',
      constraints: ['The business is a 6-month pilot.', 'It has to pay its own way, including local wages.', 'Power cuts happen, so plan for ice and cold storage.'],
      cover: COVER, judged: JUDGED,
    },
  },
  {
    slug: 'day-old-chicks', pillar: 'jobs', oldTitle: 'A local supply of day-old chicks for the farming pilot',
    title: 'A local supply of day-old chicks',
    why: 'Demand for poultry is high, but one supplier imports all the day-old chicks. A local supply could feed families and create jobs.',
    details: {
      person: 'A family starting to raise chickens for eggs and meat, who today must buy imported chicks when they’re available and at whatever price is set.',
      problem: 'With one importer, chicks are often scarce or costly, and many don’t survive the trip. Families can’t plan or grow.',
      constraints: ['Power for incubators is unreliable.', 'Feed and vet care are limited outside Honiara.', 'It should start small enough for SR&C to run as a pilot.'],
      cover: COVER, judged: JUDGED,
    },
  },
  {
    slug: 'her-lessons', pillar: 'education', oldTitle: 'Menstrual health lessons for girls in Makira Province',
    title: 'Menstrual health lessons for girls in Makira',
    why: 'Part of a possible HER Project with World Vision, where women make and sell reusable sanitary pads. Girls need simple, respectful lessons that keep them in school.',
    details: {
      person: 'A schoolgirl in Makira Province who stays home from class during her period because she has no supplies and no one has explained what is happening.',
      problem: 'Missed days add up and girls fall behind. Lessons have to respect local culture and faith, and work where there’s no internet.',
      constraints: ['No internet in most schools; printed or offline material.', 'Lessons in simple English or Pijin, with pictures.', 'Taught by local women, not visitors.'],
      cover: COVER, judged: JUDGED,
    },
  },
  {
    slug: 'job-ready', pillar: 'jobs', oldTitle: 'Job-readiness training for first-time employees',
    title: 'Job-readiness training for first-time workers',
    why: 'About 9,000 young Solomon Islanders enter the job market each year, but only about 2,100 formal jobs are created. SR&C’s new model is a job first, then a business.',
    details: {
      person: 'A young man who finished school, has never had a paid job and is about to start work on an SR&C building crew.',
      problem: 'Most of SR&C’s 600+ microloan borrowers had never held a job, and most of their businesses didn’t succeed. First-time workers need habits like timekeeping, saving and teamwork before they can run a business.',
      constraints: ['Training has to fit around paid work.', 'Little or no phone data.', 'Use local trainers and examples from SR&C’s own crews.'],
      cover: COVER, judged: JUDGED,
    },
  },
];
module.exports.RUBRIC = [
  ['Real impact', 'Real impact on a real person', 'Names a specific person and shows how their life is better.'],
  ['Local fit', 'Fit with local conditions', 'Works with cheap phones, spotty data and power, local language and cost.'],
  ['Sustainability & jobs', 'Sustainability and jobs', 'Pays its own way and creates local jobs or income.'],
  ['Feasibility', 'Feasibility for SR&C to support', 'SR&C or Orchard Charities could realistically help launch it.'],
];
