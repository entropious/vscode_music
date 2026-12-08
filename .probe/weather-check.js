// Checks src/weather.ts: parses the yandex.ru/pogoda fixtures given as arguments, then fetches
// the weather and the air live (the place Yandex finds by the IP address, or YM_WEATHER_PLACE).
//   npm run compile && node .probe/weather-check.js [rsc.txt|page.html ...]
const fs = require('fs');
const w = require('../out/weather');

for (const file of process.argv.slice(2)) {
  const text = fs.readFileSync(file, 'utf8');
  const flight = file.endsWith('.html') ? w.flightOf(text) : text;
  console.log(file.split('/').pop(), JSON.stringify(w.parseYandex(flight)));
}

const place = w.parseLocation(process.env.YM_WEATHER_PLACE);
const log = { info: console.log, warn: console.warn, debug: console.warn };
const watch = new w.WeatherWatch(() => ({ enabled: true, location: process.env.YM_WEATHER_PLACE, iqairKey: process.env.YM_IQAIR_KEY }), (weather) => {
  console.log('live', JSON.stringify(weather));
  watch.want(false);
}, log);
console.log('fetching live for', place ?? 'the IP address');
watch.want(true);
