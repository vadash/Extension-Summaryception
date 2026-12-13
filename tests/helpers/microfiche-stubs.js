const pages = new Map();

export function registerMicroficheStubPage(pageIndex, page, region = 'memory') {
    pages.set(`${region}:${pageIndex}`, page);
}

export function clearMicroficheStubPages() {
    pages.clear();
}

export function resolveMicroficheStubPage(pageIndex, region = 'memory') {
    return pages.get(`${region}:${pageIndex}`);
}
