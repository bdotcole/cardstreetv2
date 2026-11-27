
// const fetch = require('node-fetch');

async function val() {

    // Search for Mega Heracross
    const url = `https://api.justtcg.com/v1/cards/search?q=Mega%20Heracross&game=pokemon&language=en`;
    try {
        const response = await fetch(url, { method: 'GET', headers: { 'x-api-key': process.env.JUSTTCG_API_KEY } });
        const data = await response.json();

        // Print IDs
        console.log(data.data.map(c => c.id));

    } catch (e) {
        console.log(e);
    }
}
val();
