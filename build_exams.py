"""Build exams_data.json from the official BSU Geography Faculty Dropbox folder."""

import argparse
import datetime
import json
import os
import re
import subprocess
import tempfile
import zipfile
from docx import Document
import requests

DROPBOX_FOLDER_ZIP_URL = "https://www.dropbox.com/sh/g1dca9pzhjmkm4n/AADhiS7BCVNS-Km_cRONFFwza?dl=1"
OUTPUT_PATH = "exams_data.json"
MONTHS_RU_SHORT = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"]
MINSK_TZ = datetime.timezone(datetime.timedelta(hours=3))


def format_datetime_ru(dt):
    return f"{dt.day} {MONTHS_RU_SHORT[dt.month - 1]} в {dt.strftime('%H:%M')}"


def find_soffice():
    for path in ["/Applications/LibreOffice.app/Contents/MacOS/soffice", "soffice"]:
        if os.path.exists(path):
            return path
        if subprocess.run(["which", path], stdout=subprocess.PIPE, stderr=subprocess.PIPE).returncode == 0:
            return path
    raise RuntimeError("LibreOffice (soffice) не найден")


def normalize_time(raw):
    text = re.sub(r"\s+", "", raw or "")
    m = re.match(r"(\d{1,2})[.:](\d{2})", text)
    if not m:
        return text
    return f"{int(m.group(1)):02d}:{m.group(2)}"


def parse_session_meta(doc, fallback_year=None):
    today = datetime.date.today()
    if fallback_year is None:
        y1 = today.year if today.month >= 9 else today.year - 1
        y2 = y1 + 1
    else:
        y1, y2 = fallback_year

    season = "winter" if today.month in (11, 12, 1, 2) else "summer"
    for p in doc.paragraphs[:15]:
        t = re.sub(r"\s+", " ", p.text).strip()
        if not t:
            continue
        low = t.lower()
        if "зимн" in low:
            season = "winter"
        elif "летн" in low:
            season = "summer"
        ym = re.search(r"(\d{4})\s*/\s*(\d{4})", t)
        if ym:
            y1, y2 = int(ym.group(1)), int(ym.group(2))

    label = "Зимняя сессия" if season == "winter" else "Летняя сессия"
    return f"{label} {y1}/{y2}", season, y1, y2


def resolve_ddmm(ddmm, season, y1, y2):
    m = re.match(r"(\d{1,2})[.:](\d{1,2})", (ddmm or "").strip())
    if not m:
        return None
    day, month = int(m.group(1)), int(m.group(2))
    if season == "winter":
        year = y1 if month >= 9 else y2
    else:
        year = y1 if month >= 9 else y2
    try:
        return datetime.date(year, month, day)
    except ValueError:
        return None


def repair_consultation_date(cons_date, exam_date):
    """Fix decanat month typo (e.g. cons=30.01 before exam=04.01 -> 30.12)."""
    if not cons_date or not exam_date or cons_date <= exam_date:
        return cons_date
    prev_month = cons_date.month - 1 or 12
    prev_year = cons_date.year - (1 if cons_date.month == 1 else 0)
    try:
        shifted = datetime.date(prev_year, prev_month, cons_date.day)
    except ValueError:
        return cons_date
    delta = (exam_date - shifted).days
    if 1 <= delta <= 14:
        return shifted
    return cons_date


def extract_exam_files(zip_path, out_dir):
    selected = []
    newest_dt = None
    with zipfile.ZipFile(zip_path) as zf:
        for info in zf.infolist():
            name = info.filename
            if info.is_dir():
                continue
            parts = name.split("/")
            if len(parts) != 2 or parts[0].lower() != "экзамены":
                continue
            base = parts[1]
            low = base.lower()
            if not (low.endswith(".doc") or low.endswith(".docx")):
                continue
            m = re.match(r"ekz([1-4])_", low)
            if not m:
                continue
            course_override = m.group(1)
            local_path = os.path.join(out_dir, base)
            with open(local_path, "wb") as f:
                f.write(zf.read(name))
            selected.append((course_override, local_path, base))
            dt_utc = datetime.datetime(*info.date_time, tzinfo=datetime.timezone.utc)
            if newest_dt is None or dt_utc > newest_dt:
                newest_dt = dt_utc
    return sorted(selected, key=lambda x: (x[0], x[2])), newest_dt


def parse_exam_docx(docx_path, forced_course, filename):
    doc = Document(docx_path)
    title, season, y1, y2 = parse_session_meta(doc)
    entries = []
    repairs = []

    for table in doc.tables:
        for row in table.rows:
            vals = [re.sub(r"\s+", " ", c.text).strip() for c in row.cells]
            if len(vals) < 10:
                continue
            if len(set(vals)) == 1 or vals[0] == "Курс" or not vals[0].isdigit():
                continue
            _, group_raw, subject, teacher, cd, ct, cr, ed, et, er = vals[:10]
            if not group_raw or not subject or not ed:
                continue

            exam_date = resolve_ddmm(ed, season, y1, y2)
            cons_date = resolve_ddmm(cd, season, y1, y2) if cd else None
            if not exam_date:
                continue

            fixed_cons = repair_consultation_date(cons_date, exam_date)
            if cons_date and fixed_cons != cons_date:
                repairs.append(f"{filename} к.{forced_course} гр.{group_raw} '{subject}': {cons_date} -> {fixed_cons}")

            group_name = f"ГРУППА {group_raw.strip()}"
            entries.append((
                forced_course,
                group_name,
                {
                    "subject": subject.strip(),
                    "teacher": teacher.strip(),
                    "consultation": {
                        "date": fixed_cons.isoformat(),
                        "time": normalize_time(ct),
                        "room": cr.strip(),
                    } if fixed_cons else None,
                    "exam": {
                        "date": exam_date.isoformat(),
                        "time": normalize_time(et),
                        "room": er.strip(),
                    },
                },
            ))
    return title, season, entries, repairs


def build_exams(zip_override=None, output_path=OUTPUT_PATH):
    with tempfile.TemporaryDirectory() as tmpdir:
        if zip_override:
            zip_path = zip_override
        else:
            zip_path = os.path.join(tmpdir, "geo_dropbox.zip")
            res = requests.get(
                DROPBOX_FOLDER_ZIP_URL,
                headers={"User-Agent": "Mozilla/5.0"},
                timeout=60,
            )
            res.raise_for_status()
            with open(zip_path, "wb") as f:
                f.write(res.content)

        selected, newest_dt = extract_exam_files(zip_path, tmpdir)
        if not selected:
            raise RuntimeError("В папке экзамены/ на Dropbox не найдено файлов ekz1..ekz4")

        to_convert = [path for _, path, base in selected if base.lower().endswith(".doc")]
        if to_convert:
            soffice = find_soffice()
            env = dict(os.environ, TZ="Europe/Minsk")
            subprocess.run(
                [soffice, "--headless", "--convert-to", "docx", *to_convert, "--outdir", tmpdir],
                env=env,
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )

        courses = {}
        session_title = "Зимняя сессия"
        session_season = "winter"
        all_repairs = []

        for forced_course, path, base in selected:
            docx_path = os.path.splitext(path)[0] + ".docx"
            title, season, entries, repairs = parse_exam_docx(docx_path, forced_course, base)
            session_title = title
            session_season = season
            all_repairs.extend(repairs)
            for cid, g_name, item in entries:
                bucket = courses.setdefault(cid, {}).setdefault(g_name, [])
                if item not in bucket:
                    bucket.append(item)

        group_end_dates = {}
        all_exam_dates = []
        total_exams = 0
        sorted_courses = {}
        for cid in sorted(courses.keys()):
            sorted_courses[cid] = {}
            group_end_dates[cid] = {}
            for g_name in sorted(courses[cid].keys()):
                items = sorted(
                    courses[cid][g_name],
                    key=lambda x: (x["exam"]["date"], x["exam"]["time"], x["subject"]),
                )
                sorted_courses[cid][g_name] = items
                end_date = max(x["exam"]["date"] for x in items)
                group_end_dates[cid][g_name] = end_date
                all_exam_dates.append(end_date)
                total_exams += len(items)

        faculty_end_date = max(all_exam_dates) if all_exam_dates else ""
        updated_at = format_datetime_ru(newest_dt.astimezone(MINSK_TZ)) if newest_dt else ""

        payload = {
            "title": session_title,
            "season": session_season,
            "updated_at": updated_at,
            "faculty_end_date": faculty_end_date,
            "group_end_dates": group_end_dates,
            "courses": sorted_courses,
        }
        with open(output_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)

        print(f"exams_data.json готов: {session_title}, курсов={len(sorted_courses)}, экзаменов={total_exams}, конец={faculty_end_date}")
        for r in all_repairs:
            print("Автоисправление даты:", r)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--zip", dest="zip_path", default=None, help="Путь к локальному ZIP папки Dropbox")
    parser.add_argument("--out", dest="output_path", default=OUTPUT_PATH, help="Путь для сохранения JSON")
    args = parser.parse_args()
    build_exams(zip_override=args.zip_path, output_path=args.output_path)
