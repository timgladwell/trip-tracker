# trip-tracker

How're we doing on our road trip?

How far we've driven and about how far is left. Positions are fuzzed to about 10 km and delayed an hour compared to actual. The design is [ADR 0001](docs/adr/0001-trip-tracker.md).

# data source

Routing information, location identification, and region bounds are kept separately. See [a file we'll create later]() for specifications.

# development process

<img width="678" height="680" alt="image" src="https://github.com/user-attachments/assets/861afa92-5f2f-473f-b1e9-a11043f413da" />

<br>
<br>

To start developing: read [CONTRIBUTING.md](CONTRIBUTING.md) and [CLAUDE.md](CLAUDE.md). Local work needs no Cloudflare access:

<br>

```bash
npx -y npm@11 install && npx -y npm@11 test
```

# licence

tbd
