-- Incomplete translations may be drafted; immutable public versions still require
-- full bilingual content at submission and publish. Preserve the drafted source.
alter table cms_pages
  drop constraint cms_pages_nav_label_zh_check,
  drop constraint cms_pages_nav_label_en_check,
  drop constraint cms_pages_seo_title_zh_check,
  drop constraint cms_pages_seo_title_en_check,
  drop constraint cms_pages_seo_description_zh_check,
  drop constraint cms_pages_seo_description_en_check,
  add constraint cms_pages_nav_draft_pair_check check (
    char_length(trim(nav_label_zh)) <= 80 and char_length(trim(nav_label_en)) <= 80
    and greatest(char_length(trim(nav_label_zh)), char_length(trim(nav_label_en))) >= 1),
  add constraint cms_pages_title_draft_pair_check check (
    (trim(seo_title_zh) = '' or char_length(trim(seo_title_zh)) between 2 and 180)
    and (trim(seo_title_en) = '' or char_length(trim(seo_title_en)) between 2 and 180)
    and greatest(char_length(trim(seo_title_zh)), char_length(trim(seo_title_en))) >= 2),
  add constraint cms_pages_description_draft_pair_check check (
    (trim(seo_description_zh) = '' or char_length(trim(seo_description_zh)) between 4 and 400)
    and (trim(seo_description_en) = '' or char_length(trim(seo_description_en)) between 4 and 400)
    and greatest(char_length(trim(seo_description_zh)), char_length(trim(seo_description_en))) >= 4);
