import fs from 'node:fs/promises';
import path from 'node:path';
import { PlacesClient } from './dist/src/client.js';
import { createLlmClient } from './dist/src/web-server.js';
import { generateBusinessSites } from './dist/src/site-generator.js';

async function main() {
  const googleKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!googleKey) {
    console.error('GOOGLE_MAPS_API_KEY environment variable is required');
    process.exit(1);
  }
  
  const placesClient = new PlacesClient({ apiKey: googleKey });
  const llmClient = createLlmClient(process.env);
  
  const outputDir = path.resolve('out/test-sites');
  await fs.mkdir(outputDir, { recursive: true });

  const selectedPlaces = [
    // 2 Without website:
    {
      place_id: 'ChIJy0IcEwA1K4gRS95yH1NrTxw',
      name: 'Meet U Nail Salon',
      has_website: false,
      website: '',
      category: 'nail salon'
    },
    {
      place_id: 'ChIJQ7GGte7N1IkRJ5Uxnh0gQlw',
      name: 'Kimmy Nails & Spa',
      has_website: false,
      website: '',
      category: 'nail salon'
    },
    // 1 With website:
    {
      place_id: 'ChIJkWLDIfBKPKwRnLATfCN8TAE',
      name: '1997 Nail Bar Downtown Toronto',
      has_website: true,
      website: 'https://1997nailbar.com/',
      category: 'nail salon'
    }
  ];

  console.log('Generating websites for the 3 businesses...');
  try {
    const manifest = await generateBusinessSites({
      businesses: selectedPlaces,
      placesClient,
      llmClient,
      outputDir
    });
    console.log('Website generation complete! Manifest:');
    console.log(JSON.stringify(manifest, null, 2));
  } catch (error) {
    console.error('Generation failed:', error);
    process.exit(1);
  }
}

main();
