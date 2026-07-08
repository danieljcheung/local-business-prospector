import { PlacesClient } from './dist/src/client.js';
import { runProspecting } from './dist/src/prospector.js';

async function main() {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) {
    console.error('GOOGLE_MAPS_API_KEY environment variable is required');
    process.exit(1);
  }

  const client = new PlacesClient({ apiKey });
  
  console.log('Searching for nail salons and barber shops in Toronto...');
  const businesses = await runProspecting({
    area: 'Toronto, ON',
    categories: ['nail salon', 'barber shop'],
    limit: 20,
    client,
    searchScope: 'rich'
  });

  console.log(`Found ${businesses.length} businesses.`);
  
  const withWebsite = businesses.filter(b => b.has_website);
  const withoutWebsite = businesses.filter(b => !b.has_website);

  console.log('\n--- WITH WEBSITE ---');
  withWebsite.forEach((b, idx) => {
    console.log(`${idx + 1}. Name: "${b.name}" | Place ID: ${b.place_id} | Website: ${b.website}`);
  });

  console.log('\n--- WITHOUT WEBSITE ---');
  withoutWebsite.forEach((b, idx) => {
    console.log(`${idx + 1}. Name: "${b.name}" | Place ID: ${b.place_id}`);
  });
}

main().catch(err => {
  console.error('Error during prospecting search:', err);
  process.exit(1);
});
