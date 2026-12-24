#!/usr/bin/env python3
"""Fill or repair movie/book cover URLs in the archive data file.

Usage:
    python3 scripts/fetch-covers.py path/to/data.json [--only-missing] [--out path/to/out.json]

Movie covers come from IMDb's public suggestion endpoint (matched by IMDb ID
from the movie URL first, then by title) and fall back to TMDB og:image.
Book covers come from Open Library.
"""
import argparse
import difflib
import json
import re
import sys
import urllib.parse
import urllib.request
from collections import Counter

UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'


def fetch_text(url, timeout=15):
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode('utf-8', 'ignore')


def fetch_json(url, timeout=15):
    return json.loads(fetch_text(url, timeout))


def imdb_suggest(query):
    try:
        return fetch_json('https://v2.sg.media-imdb.com/suggestion/x/' + urllib.parse.quote(query.lower()) + '.json')
    except Exception:
        return {}


def imdb_cover(item):
    candidates = []
    tt = re.search(r'(tt\d{6,10})', item.get('url') or '')
    tt_id = tt.group(1) if tt else ''
    title = item.get('title') or ''
    base = re.sub(r'\s*\([^)]*\)\s*$', '', title)
    parts = re.split(r'\s*/\s*', base, maxsplit=1)
    en = parts[-1] if len(parts) > 1 else parts[0]
    zh = parts[0]
    if tt_id:
        candidates.append(imdb_suggest(tt_id))
    for q in (en, zh):
        if q:
            candidates.append(imdb_suggest(q))
    for data in candidates:
        entries = [x for x in data.get('d', []) if str(x.get('id', '')).startswith('tt')]
        if tt_id:
            exact = [x for x in entries if x.get('id') == tt_id]
            if exact and (exact[0].get('i') or {}).get('imageUrl'):
                return exact[0]['i']['imageUrl']
        for x in entries:
            if (x.get('l') or '').lower() == en.lower() and (x.get('i') or {}).get('imageUrl'):
                return x['i']['imageUrl']
        for x in entries:
            ratio = difflib.SequenceMatcher(None, (x.get('l') or '').lower(), en.lower()).ratio()
            if ratio > 0.75 and (x.get('i') or {}).get('imageUrl'):
                return x['i']['imageUrl']
    return None


def tmdb_cover(item):
    url = item.get('url') or ''
    if 'themoviedb.org' not in url:
        return None
    try:
        html = fetch_text(url if url.endswith('/') else url + '/')
        match = re.search(r'<meta[^>]*property="og:image"[^>]*content="([^"]+)"', html)
        if match:
            return match.group(1)
    except Exception:
        pass
    return None


def normalize_amazon(url):
    if url and 'm.media-amazon.com' in url:
        return url.replace('._V1_.jpg', '._V1_QL75_UX300_.jpg')
    return url


def book_cover(item):
    title = re.sub(r'\s*\([^)]*\)\s*$', '', item.get('title') or '')
    parts = re.split(r'\s*/\s*', title, maxsplit=1)
    queries = [parts[-1] if len(parts) > 1 else parts[0], parts[0]]
    author = item.get('author') or ''
    # split "中文名 (English Name)" and keep tokens for matching
    author_tokens = [token.strip().lower() for token in re.split(r'[()/,]', author) if token.strip()]
    for query in queries:
        try:
            data = fetch_json('https://openlibrary.org/search.json?title=' + urllib.parse.quote(query) + '&limit=8')
            docs = [d for d in data.get('docs', []) if d.get('cover_i')]
            # prefer entries whose author matches the requested author
            for doc in docs:
                names = ' '.join(doc.get('author_name') or []).lower()
                if author_tokens and any(token in names or names in token for token in author_tokens):
                    return 'https://covers.openlibrary.org/b/id/' + str(doc['cover_i']) + '-L.jpg'
            if docs:
                return 'https://covers.openlibrary.org/b/id/' + str(docs[0]['cover_i']) + '-L.jpg'
        except Exception:
            pass
    return None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('data_file')
    parser.add_argument('--only-missing', action='store_true', help='only fill entries without a cover')
    parser.add_argument('--out')
    args = parser.parse_args()

    with open(args.data_file, encoding='utf-8') as fh:
        data = json.load(fh)

    movies = data.get('movies', [])
    books = data.get('books', [])
    counts = Counter(m.get('cover') for m in movies if m.get('cover'))
    duplicated = {url for url, n in counts.items() if n > 1 and '/best-of/' not in url}
    # also detect the IMDb "Best Of" promo image that leaks in via suggestion ranking
    promo_prefix = 'MV5BMDFkMjQ2MWMtMTliYi00MWZmLWJmOGYtZjE5MDM1YmU2ZDMy'
    for item in movies:
        cover = item.get('cover')
        needs = not cover or (args.only_missing is False and (cover in duplicated or promo_prefix in cover))
        if args.only_missing and cover:
            continue
        if needs:
            new_cover = normalize_amazon(imdb_cover(item) or tmdb_cover(item))
            if new_cover:
                item['cover'] = new_cover
                print('movie', item.get('id'), item.get('title'), '->', new_cover)
            else:
                print('movie', item.get('id'), item.get('title'), '-> NO COVER', file=sys.stderr)
    for item in books:
        if args.only_missing and item.get('cover'):
            continue
        if not item.get('cover') or not args.only_missing:
            new_cover = book_cover(item)
            if new_cover:
                item['cover'] = new_cover
                print('book', item.get('id'), item.get('title'), '->', new_cover)

    out = args.out or args.data_file
    with open(out, 'w', encoding='utf-8') as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
    cover_counts = Counter(m.get('cover') for m in movies if m.get('cover'))
    print('unique movie covers:', len(cover_counts), 'of', len(movies))


if __name__ == '__main__':
    main()
