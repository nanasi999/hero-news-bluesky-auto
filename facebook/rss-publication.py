"""Read only original publication metadata from the site's public RSS."""
import datetime
import json
import re
import sys
import xml.etree.ElementTree as ET

try:
    data = sys.stdin.buffer.read(4 * 1024 * 1024 + 1)
    if len(data) > 4 * 1024 * 1024:
        raise ValueError('unsafe XML')
    text = data.decode('utf-8-sig')
    if '\x00' in text or re.search(r'<!\s*(?:DOCTYPE|ENTITY)', text, re.I):
        raise ValueError('unsafe XML')
    root = ET.fromstring(text)
    if root.tag != 'rss' or len(root.findall('channel')) != 1:
        raise ValueError('invalid RSS')
    channel = root.find('channel')
    if len(channel.findall('link')) != 1 or channel.findtext('link') not in ('https://hero-news.com', 'https://hero-news.com/'):
        raise ValueError('wrong source')
    rows = []
    for item in channel.findall('item'):
        values = {}
        for field in ('link', 'guid', 'pubDate'):
            nodes = item.findall(field)
            if len(nodes) != 1 or len(nodes[0]) or not nodes[0].text:
                raise ValueError('ambiguous field')
            values[field] = nodes[0].text.strip()
        if not re.fullmatch(r'https://hero-news\.com/archives/[A-Za-z0-9_-]+\.html', values['link']):
            raise ValueError('wrong link')
        guid = re.fullmatch(r'https?://hero-news\.com/\?p=([1-9]\d*)', values['guid'])
        if not guid or int(guid[1]) > 9007199254740991:
            raise ValueError('wrong ID')
        published = datetime.datetime.strptime(values['pubDate'], '%a, %d %b %Y %H:%M:%S %z')
        if published.strftime('%a, %d %b %Y %H:%M:%S %z') != values['pubDate']:
            raise ValueError('invalid original date')
        rows.append({'id': int(guid[1]), 'link': values['link'], 'time': int(published.timestamp() * 1000)})
    if len({row['id'] for row in rows}) != len(rows) or len({row['link'] for row in rows}) != len(rows):
        raise ValueError('duplicate identity')
    json.dump(rows, sys.stdout, ensure_ascii=True)
except Exception:
    sys.stderr.write('Invalid publication feed\n')
    sys.exit(1)
