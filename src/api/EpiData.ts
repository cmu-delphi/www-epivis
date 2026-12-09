/* eslint-disable @typescript-eslint/restrict-template-expressions */
import UIkit from 'uikit';
import { appendIssueToTitle } from '../components/dialogs/utils';
import {
  cdcLocations,
  covidHospLocations,
  firstDate,
  firstEpiWeek,
  fluSurvRegions,
  fluViewRegions,
  gftLocations,
  ghtLocations,
  nidssDengueLocations,
  nidssFluLocations,
  nowcastLocations,
  quidelLocations,
  sensorLocations,
  sensorNames,
  twitterLocations,
  wikiArticles,
} from '../data/data';
import DataSet, { DataGroup } from '../data/DataSet';
import EpiDate from '../data/EpiDate';
import EpiPoint from '../data/EpiPoint';
import { get } from 'svelte/store';
import { apiKey, expandedDataGroups, storeApiKeys } from '../apiState';
import { isAvailableInV5 } from './v5Availability';

// import DataSet from "../data/DataSet";
// import EpiDate from "../data/EpiDate";
// import EpiPoint from "../data/EpiPoint";

export function epiRange(from: string | number, to: string | number): string {
  return `${from}-${to}`;
}

// find the current epiweek and date
const date = new Date();
const epidate = new EpiDate(date.getFullYear() + 1900, date.getMonth() + 1, date.getDate());
export const currentEpiWeek = epidate.getEpiYear() * 100 + epidate.getEpiWeek();
export const currentDate = epidate.getYear() * 10000 + epidate.getMonth() * 100 + epidate.getDay();

declare const process: { env: Record<string, string> };
const ENDPOINT = process.env.EPIDATA_ENDPOINT_URL;
const CAST_API_V5_ENDPOINT = process.env.EPIDATA_CAST_API_V5_ENDPOINT_URL;

export const fetchOptions: RequestInit = process.env.NODE_ENV === 'development' ? { cache: 'force-cache' } : {};

export interface CovidcastMetaSourceEntry {
  version_range: { latest: string; first: string };
  time_value_range: { latest: string; first: string };
  signals: string[];
  geo_types: string[];
}

export type CovidcastMetaResponse = Record<string, CovidcastMetaSourceEntry>;

export type PopHiveExtraKeyValues = Record<string, string[]>;

export type NWSSGeoValue = {
  county: string;
  sewersheds: string[];
};

function processResponse<T>(response: Response): Promise<T> {
  if (response.ok) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return response.json();
  }
  return response.text().then((text) => {
    throw new Error(`[${response.status}] ${text}`);
  });
}

export function fetchImpl<T>(url: URL): Promise<T> {
  const urlGetS = url.toString();
  if (urlGetS.length < 4096) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return fetch(url.toString(), fetchOptions).then((d) => {
      return processResponse(d);
    });
  }
  const params = new URLSearchParams(url.searchParams);
  url.searchParams.forEach((d) => url.searchParams.delete(d));
  // eslint-disable-next-line @typescript-eslint/no-unsafe-return
  return fetch(url.toString(), {
    ...fetchOptions,
    method: 'POST',
    body: params,
  }).then((d) => {
    return processResponse(d);
  });
}

// generic epidata loader
type ResponseSchema = 'v4' | 'v5';

// How a v5 response's rows are split into series: either a column whose value names
// the series, or a function deriving the name from the whole row (for sources where
// one column is not enough, e.g. FluView ILINet's signal + age_group). A null key
// means the row has no series of its own.
export type SeriesKey = string | ((row: Record<string, unknown>) => string | null);

function seriesKeyOf(seriesKey: SeriesKey, row: Record<string, unknown>): string | null {
  if (typeof seriesKey === 'function') {
    return seriesKey(row);
  }
  const value = row?.[seriesKey];
  return value != null ? String(value) : null;
}

function loadEpidata(
  name: string,
  epidata: Record<string, unknown>[],
  columns: string[],
  columnRenamings: Record<string, string>,
  params: Record<string, unknown>,
  seriesKey: SeriesKey | undefined,
  responseSchema: ResponseSchema,
): DataGroup {
  const datasets: DataSet[] = [];
  const colRenamings = new Map(Object.entries(columnRenamings));

  for (const col of columns) {
    const seriesPoints = new Map<string, EpiPoint[]>();
    for (const row of epidata) {
      let date: EpiDate;
      if (responseSchema === 'v4') {
        if (row != null && typeof row.time_value === 'number') {
          const timeValue = row.time_value;
          if (timeValue.toString().length == 6) {
            row.epiweek = timeValue;
          } else {
            row.date = timeValue.toString();
          }
        }

        if (row != null && (typeof row.date === 'string' || typeof row.date === 'number')) {
          date = EpiDate.parse(row.date.toString());
        } else if (row != null && typeof row.epiweek === 'number') {
          const year = Math.floor(row.epiweek / 100);
          const week = row.epiweek % 100;
          date = EpiDate.fromEpiweek(year, week);
        } else {
          throw new Error(`missing date/week column in response`);
        }
      } else {
        if (row != null && typeof row.reference_time === 'string') {
          date = EpiDate.parse(row.reference_time);
        } else {
          throw new Error(`missing reference_time column in response`);
        }
      }
      const key = (seriesKey && seriesKeyOf(seriesKey, row)) ?? '';
      const bucket = seriesPoints.get(key) ?? [];
      bucket.push(new EpiPoint(date, row[col] as number));
      seriesPoints.set(key, bucket);
    }

    for (const [key, points] of seriesPoints) {
      points.sort((a, b) => a.getDate().getIndex() - b.getDate().getIndex());
      // A series whose every value is null has nothing to plot. Individual null
      // points are kept (the chart draws them as gaps), but an all-null series is
      // dropped so it neither shows up as an empty indicator nor counts as data -
      // v5 in particular can return a full set of rows with `value: null`.
      if (points.some((point) => point.getValue() != null)) {
        const base = colRenamings.has(col) ? colRenamings.get(col)! : col;
        // An empty renaming means "the series key alone is the name" - used by v5
        // variants whose single `value` column is split into series by `seriesKey`,
        // so their titles match the equivalent v4 column names exactly. In that case
        // the renaming map is consulted a second time, by key, so a v5 variant can
        // also relabel individual signals (e.g. wili -> %wILI).
        const seriesTitle = key ? (base ? `${base} ${key}` : colRenamings.get(key) ?? key) : base;
        datasets.push(new DataSet(points, seriesTitle, params));
      }
    }
  }
  return new DataGroup(name, datasets);
}

function cleanParams(params: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  Object.entries(params).forEach(([key, value]) => {
    if (value != null && value !== '' && !key.startsWith('_')) {
      clean[key] = value;
    }
  });
  return clean;
}

export function loadDataSet(
  title: string,
  endpoint: string,
  fixedParams: Record<string, unknown>,
  userParams: Record<string, unknown>,
  columns: string[],
  api_key = '',
  columnRenamings: Record<string, string> = {},
  // add additional labels for the error message
  additionalLabels: Record<string, string> = {},
  baseUrl: string = ENDPOINT,
  apiPath: string = endpoint,
  seriesKey?: SeriesKey,
  expectedSeriesKeyValues?: string[],
  // extra fields stored on the resulting DataSets for display/title purposes only
  // (e.g. a human-readable label) - never sent as part of the API request
  displayParams: Record<string, unknown> = {},
  responseSchema: ResponseSchema = 'v4',
  // called instead of showing the "returned no data" alert when the response has
  // nothing plottable - lets a caller retry the request elsewhere (e.g. on v4)
  onNoData?: () => Promise<DataGroup | null>,
): Promise<DataGroup | null> {
  const duplicates = get(expandedDataGroups).filter((d) => d.title == title);
  if (duplicates.length > 0) {
    return UIkit.modal
      .alert(
        `
    <div class="uk-alert uk-alert-error">
      Cannot import duplicate dataset: <b>${title}.</b>
    </div>`,
      )
      .then(() => null);
  }
  let url_string = baseUrl + `/${apiPath}/`;
  if (api_key !== '') {
    url_string += `?api_key=${api_key}`;
  }
  const url = new URL(url_string);
  const params = cleanParams(userParams);
  Object.entries(fixedParams).forEach(([key, value]) => {
    url.searchParams.set(key, String(value));
  });
  Object.entries(params).forEach(([key, value]) => {
    url.searchParams.set(key, String(value));
  });
  url.searchParams.set('format', 'json');
  return fetchImpl<Record<string, unknown>[]>(url)
    .then((res) => {
      try {
        const data = loadEpidata(
          title,
          res,
          columns,
          columnRenamings,
          { _endpoint: endpoint, ...displayParams, ...params },
          seriesKey,
          responseSchema,
        );
        let missingKeys: string[] = [];
        if (seriesKey && expectedSeriesKeyValues && expectedSeriesKeyValues.length > 0) {
          // Only rows carrying at least one non-null value count, so a key whose
          // rows are all null is reported as missing, matching the dropped series.
          const actualKeys = new Set(
            res
              .filter((row) => columns.some((col) => row[col] != null))
              .map((row) => seriesKeyOf(seriesKey, row))
              .filter((value): value is string => value != null),
          );
          missingKeys = expectedSeriesKeyValues.filter((key) => !actualKeys.has(key));
        }
        if (data.datasets.length == 0) {
          if (onNoData) {
            return onNoData();
          }
          return UIkit.modal
            .alert(
              `
        <div class="uk-alert uk-alert-error">
          <a href="${url.href}">API Link</a> returned no data for ${
                additionalLabels.titleLabel
              }, which suggests that the API has no available information for the selected ${
                additionalLabels.selectionLabel
              }${missingKeys.length > 0 ? ` (requested: ${missingKeys.join(', ')})` : ''}.
        </div>`,
            )
            .then(() => null);
        }
        data.missingSeriesKeyValues = missingKeys;
        return data;
      } catch (error) {
        console.warn('failed loading data', error);
        // EpiData API error - JSON with "message" property
        if ('message' in res) {
          const message = res['message' as keyof typeof res];
          return UIkit.modal
            .alert(
              `
          <div class="uk-alert uk-alert-error">
            [f01] Failed to fetch API data from <a href="${url.href}">API Link</a>:<br/><i>${message}</i>
          </div>`,
            )
            .then(() => null);
        }
        // Fallback for generic error
        return UIkit.modal
          .alert(
            `
        <div class="uk-alert uk-alert-error">
          [f02] Failed to fetch API data from <a href="${url.href}">API Link</a>:<br/><i>${error}</i>
        </div>`,
          )
          .then(() => null);
      }
    })
    .catch((error) => {
      console.warn('failed fetching data', error);
      return UIkit.modal
        .alert(
          `
      <div class="uk-alert uk-alert-error">
        [f03] Failed to fetch API data from <a href="${url.href}">API Link</a>:<br/><i>${error}</i>
      </div>`,
        )
        .then(() => null);
    });
}

export interface FallbackRequestVariant {
  // Logical endpoint key, persisted on the resulting DataSet as `params._endpoint`.
  // Must match a key in `deriveLinkDefaults`'s `lookups` table so shared links can
  // re-import this dataset - it is NOT necessarily the URL path segment (see apiPath).
  endpoint: string;
  fixedParams: Record<string, unknown>;
  userParams: Record<string, unknown>;
  columns: string[];
  columnRenamings?: Record<string, string>;
  baseUrl: string;
  // Actual URL path segment; defaults to `endpoint` when omitted. Set this
  // explicitly whenever the URL path differs from the persisted `endpoint` key
  // (e.g. a v5 variant using the `viz` path under a `covidcast`-keyed endpoint).
  apiPath?: string;
  seriesKey?: SeriesKey;
  expectedSeriesKeyValues?: string[];
  displayParams?: Record<string, unknown>;
  // Credential for this variant's host, overriding loadDataSetWithFallback's
  // `api_key`. Lets a v4 variant keep a v4-only key (e.g. FluView's `auth`) for the
  // retry after an empty v5 answer, when `api_key` was chosen for the v5 request.
  apiKey?: string;
  // Group title for this variant's data, overriding loadDataSetWithFallback's
  // `title`. Lets a v4 variant name a parameter v5 cannot honour (e.g. `lag`): the
  // title passed in describes the v5 request, so a retry on v4 after an empty v5
  // answer would otherwise label lagged data as unlagged.
  title?: string;
}

// Checks v5 metadata for (source, signal) and dispatches to loadDataSet with
// whichever of `v4`/`v5` request shapes matches. The routing decision is made
// up front from cached metadata, with one exception: if v5 answers but with
// nothing plottable (no rows, or rows whose values are all null - v5 lists
// signals in metadata for geos it has no values for), the request is retried
// once on v4. Failed v5 requests (HTTP/network errors) are not retried.
//
// A null `v5` variant pins the request to v4 regardless of what the metadata
// says. Callers use this for selections v5 cannot express at all - e.g. a
// FluView region with no v5 geo_type equivalent - where source-level
// availability is not enough to decide.
export function loadDataSetWithFallback(
  title: string,
  source: string,
  signal: string,
  api_key: string,
  additionalLabels: Record<string, string>,
  v4: FallbackRequestVariant,
  v5: FallbackRequestVariant | null,
): Promise<DataGroup | null> {
  const load = (
    variant: FallbackRequestVariant,
    responseSchema: ResponseSchema,
    onNoData?: () => Promise<DataGroup | null>,
  ) =>
    loadDataSet(
      variant.title ?? title,
      variant.endpoint,
      variant.fixedParams,
      variant.userParams,
      variant.columns,
      variant.apiKey ?? api_key,
      variant.columnRenamings ?? {},
      additionalLabels,
      variant.baseUrl,
      variant.apiPath ?? variant.endpoint,
      variant.seriesKey,
      variant.expectedSeriesKeyValues,
      variant.displayParams ?? {},
      responseSchema,
      onNoData,
    );
  return (v5 == null ? Promise.resolve(false) : isAvailableInV5(source, signal)).then((useV5) => {
    if (useV5 && v5 != null) {
      return load(v5, 'v5', () => {
        console.warn(`v5 returned no values for ${source}:${signal}; falling back to v4`);
        return load(v4, 'v4');
      });
    }
    return load(v4, 'v4');
  });
}

export function fetchCOVIDcastMeta(
  api_key: string,
): Promise<{ geo_type: string; signal: string; data_source: string; time_type?: string }[]> {
  let url_string = ENDPOINT + `/covidcast_meta/`;
  if (api_key !== '') {
    url_string += `?api_key=${api_key}`;
  }
  const url = new URL(url_string);
  url.searchParams.set('format', 'json');
  return fetchImpl<{ geo_type: string; signal: string; data_source: string; time_type?: string }[]>(url).catch(
    (error) => {
      console.warn('failed fetching data', error);
      return [];
    },
  );
}

export function fetchPopHiveMeta(api_key: string): Promise<CovidcastMetaResponse> {
  let url_string = CAST_API_V5_ENDPOINT + `/metadata/?source=pophive`;
  if (api_key !== '') {
    url_string += `&token=${api_key}`;
  }
  const url = new URL(url_string);
  return fetchImpl<CovidcastMetaResponse>(url).catch((error) => {
    console.warn('failed fetching data', error);
    return {} as CovidcastMetaResponse;
  });
}

export function fetchPopHiveExtraKeyValues(api_key: string): Promise<PopHiveExtraKeyValues> {
  let url_string = CAST_API_V5_ENDPOINT + `/metadata/extra_key_values/?source=pophive`;
  if (api_key !== '') {
    url_string += `&token=${api_key}`;
  }
  const url = new URL(url_string);
  return fetchImpl<{ extra_key_values: PopHiveExtraKeyValues }>(url)
    .then((res) => res.extra_key_values ?? {})
    .catch((error) => {
      console.warn('failed fetching extra key values', error);
      return {} as PopHiveExtraKeyValues;
    });
}

// Group-title suffix naming a v5 fill_method, empty when none was asked for.
function fillMethodSuffix(fill_method: string | null | undefined): string {
  return fill_method ? `, fill_method:${fill_method}` : '';
}

export function importPopHive({
  signal,
  geo_type,
  geo_value,
  extra_keys,
  fill_method,
  api_key,
}: {
  signal: string;
  geo_type: string;
  geo_value: string;
  extra_keys: string;
  fill_method: string;
  api_key: string;
}): Promise<DataGroup | null> {
  // fill_method selects different data, and loadDataSet rejects a group whose title is
  // already loaded, so it has to be in the title for each method to be importable.
  const title = `[API] PopHive: pophive:${signal} (${geo_type}:${geo_value}, ${extra_keys}${fillMethodSuffix(
    fill_method,
  )})`;
  if (!api_key && get(storeApiKeys)) {
    api_key = get(apiKey);
  }
  const additionalLabels = {
    titleLabel: 'PopHive (pophive:' + signal + ')',
    selectionLabel: 'location: ' + geo_type + ':' + geo_value,
    dataSourceDocumentationUrl: '',
    dataSourceDescription:
      'BETA Cosmos by Pophive provides COVID-19, Influenza, and respiratory syncytial virus (RSV) cases in the emergency Department (ED). This data originates from the Epic Cosmos system.',
  };
  return loadDataSet(
    title,
    'pophive',
    {},
    { source: 'pophive', signal, geo_type, geo_value, extra_keys, fill_method },
    ['value'],
    api_key,
    {},
    additionalLabels,
    CAST_API_V5_ENDPOINT,
    'viz',
    undefined,
    undefined,
    {},
    'v5',
  ).then((ds) => {
    if (ds instanceof DataGroup) {
      ds.defaultEnabled = ['value'];
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
    }
    return ds;
  });
}

export function fetchNwssMeta(api_key: string): Promise<CovidcastMetaResponse> {
  let url_string = CAST_API_V5_ENDPOINT + `/metadata/?source=nwss`;
  if (api_key !== '') {
    url_string += `&token=${api_key}`;
  }
  const url = new URL(url_string);
  return fetchImpl<CovidcastMetaResponse>(url).catch((error) => {
    console.warn('failed fetching data', error);
    return {} as CovidcastMetaResponse;
  });
}

export function importNwss({
  signal,
  geo_type,
  geo_value,
  geo_label,
  extra_keys,
  fill_method,
  api_key,
}: {
  signal: string;
  geo_type: string;
  geo_value: string;
  geo_label?: string;
  extra_keys: string;
  fill_method: string;
  api_key: string;
}): Promise<DataGroup | null> {
  // extra_keys looks like "nwss_source:CDC_Biobot"; extract the source name so
  // datasets differing only by source get distinct titles
  const nwssSource = extra_keys ? extra_keys.split(':').pop() ?? '' : '';
  // prefer the county name (geo_label) over the raw, potentially long comma-separated
  // list of sewershed ids in geo_value for the group title/selection label
  const geoDisplay = geo_label || geo_value;
  // fill_method is in the title for the same reason as PopHive's.
  const title = `[API] NWSS: nwss:${signal} (${geo_type}:${geoDisplay}${
    nwssSource ? `, ${nwssSource}` : ''
  }${fillMethodSuffix(fill_method)})`;
  if (!api_key && get(storeApiKeys)) {
    api_key = get(apiKey);
  }
  const additionalLabels = {
    titleLabel: 'NWSS (nwss:' + signal + ')',
    selectionLabel: 'location: ' + geo_type + ':' + geoDisplay + (nwssSource ? ', source: ' + nwssSource : ''),
    dataSourceDocumentationUrl: '',
    dataSourceDescription:
      'BETA The National Wastewater Surveillance System Program (NWSS) is an effort to track infectious deieases through wastewater across the country. This dataset in particular tracks wastewater sample data for COVID-19, mealses, influenza, mpox, rsv, and avian influenza',
  };
  const seriesLabel = `${signal}${nwssSource ? ` (${nwssSource})` : ''}, sewershed:`;
  const expectedSewersheds = geo_value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return loadDataSet(
    title,
    'nwss',
    {},
    { source: 'nwss', signal, geo_type, geo_value, fill_method, extra_keys },
    ['value'],
    api_key,
    { value: seriesLabel },
    additionalLabels,
    CAST_API_V5_ENDPOINT,
    'viz',
    'geo_value', // <-- one DataSet per sewershed
    expectedSewersheds,
    geo_label ? { geo_label } : {},
    'v5',
  ).then((ds) => {
    if (ds instanceof DataGroup) {
      ds.defaultEnabled = ds.datasets.filter((d): d is DataSet => d instanceof DataSet).map((d) => d.title);
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
      if (ds.missingSeriesKeyValues.length > 0) {
        const missingIds = ds.missingSeriesKeyValues;
        ds.missingSeriesKeyValues = missingIds.map((id) => `${seriesLabel} ${id} (no data)`);
        void UIkit.modal.alert(
          `
        <div class="uk-alert uk-alert-warning">
          No data was returned for ${missingIds.length > 1 ? 'sewersheds' : 'sewershed'} <b>${missingIds.join(
            ', ',
          )}</b> (${additionalLabels.titleLabel}, ${
            additionalLabels.selectionLabel
          }). The chart includes data for the remaining sewersheds only.
        </div>`,
        );
      }
    }
    return ds;
  });
}

export function importCDC({ locations, auth }: { locations: string; auth?: string }): Promise<DataGroup | null> {
  const regionLabel = cdcLocations.find((d) => d.value === locations)?.label ?? '?';
  const title = `[API] CDC Page Hits: ${regionLabel}`;
  const additionalLabels = {
    titleLabel: 'CDC Page Hist',
    selectionLabel: 'location: ' + regionLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/cdc.html',
    dataSourceDescription:
      'This data source tracks public interest in influenza by counting visits to specific informational pages on the CDC website. Delphi receives server log summaries directly from the CDC, which count page hits for key topics such as ‘Flu Symptoms & Severity’, ‘How Flu Spreads’, and ‘What To Do If You Get Sick’. These counts act as a proxy for information-seeking behavior related to the flu.',
  };
  return loadDataSet(
    title,
    'cdc',
    {
      epiweeks: epiRange(firstEpiWeek.cdc, currentEpiWeek),
    },
    { locations },
    ['total', 'num1', 'num2', 'num3', 'num4', 'num5', 'num6', 'num7', 'num8'],
    auth,
    {},
    additionalLabels,
  ).then((ds) => {
    if (ds instanceof DataGroup) {
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
    }
    return ds;
  });
}

// COVIDcast and v5 disagree about the spelling of a few source names, so the
// `data_source` the dialog works with is not always the `source` v5 knows. Without
// a translation the availability check simply never matches and the source stays on
// v4 forever - a silent non-migration rather than a visible failure, which is why
// this is an explicit table: a new mismatch should be added here deliberately
// rather than papered over with a global hyphen/underscore substitution, which
// would also rewrite the many COVIDcast sources v5 does not carry at all.
const COVIDCAST_V5_SOURCE_ALIASES: Record<string, string> = {
  'nchs-mortality': 'nchs_mortality',
};

function covidcastV5Source(data_source: string): string {
  return COVIDCAST_V5_SOURCE_ALIASES[data_source] ?? data_source;
}

export function importCOVIDcast({
  data_source,
  geo_type,
  geo_value,
  signal,
  time_type = 'day',
  api_key,
}: {
  data_source: string;
  signal: string;
  time_type?: string;
  geo_type: string;
  geo_value: string;
  api_key: string;
}): Promise<DataGroup | null> {
  const title = `[API] COVIDcast: ${data_source}:${signal} (${geo_type}:${geo_value})`;
  if (!api_key && get(storeApiKeys)) {
    // if no API key was passed to this method, but we have a saved one, use it...
    // this gets around access control and rate limiting when using an epivis "shared"
    // link (an URL-encoded signal list, processed through `deriveLinkDefaults`).
    api_key = get(apiKey);
  }
  const additionalLabels = {
    titleLabel: 'COVIDcast (' + data_source + ':' + signal + ')',
    selectionLabel: 'location: ' + geo_type + ':' + geo_value,
    dataSourceDocumentationUrl: `https://cmu-delphi.github.io/delphi-epidata/api/covidcast-signals/${data_source}.html`,
    dataSourceDescription: `This dataset provides daily COVID-19 case and hospitalization data sourced from the COVIDcast API. The data is aggregated from multiple sources, including public health labs (ILINet) and clinical labs (WHO_NREVSS), to provide a comprehensive view of COVID-19 activity in the United States.`,
  };
  // Used both to probe v5 availability and as the v5 request's `source`; the two
  // must agree or the check passes and the request then 404s.
  const v5Source = covidcastV5Source(data_source);
  return loadDataSetWithFallback(
    title,
    v5Source,
    signal,
    api_key,
    additionalLabels,
    {
      endpoint: 'covidcast',
      fixedParams: {
        time_type: time_type,
        time_values:
          time_type === 'day'
            ? epiRange(firstDate.covidcast, currentDate)
            : epiRange(firstEpiWeek.covidcast, currentEpiWeek),
      },
      userParams: { data_source, signal, time_type, geo_type, geo_value },
      columns: ['value', 'stderr', 'sample_size'],
      baseUrl: ENDPOINT,
    },
    {
      // `endpoint` must stay 'covidcast' (not 'viz'): it's the key persisted as
      // `params._endpoint` on the resulting DataSet, and `deriveLinkDefaults`'s
      // `lookups` table resolves shared-link re-imports by that key, not by
      // `apiPath`. Using 'viz' here would silently drop this dataset from any
      // shared link, since `lookups.viz` doesn't exist.
      endpoint: 'covidcast',
      apiPath: 'viz',
      fixedParams: {},
      userParams: { source: v5Source, signal, geo_type, geo_value },
      // Persisted alongside the URL params (but never sent as part of the
      // request) so a reloaded shared link has `data_source`/`time_type`
      // available when `importCOVIDcast` re-destructures its arguments. This keeps
      // COVIDcast's spelling, not the aliased v5 one, since that is what the
      // re-import and the dialog's own source list expect.
      displayParams: { data_source, time_type },
      columns: ['value'],
      baseUrl: CAST_API_V5_ENDPOINT,
    },
  ).then((ds) => {
    // get inside the Promise and make sure its not null,
    // then enable display of 'value' data
    if (ds instanceof DataGroup) {
      ds.defaultEnabled = ['value'];
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
    }
    return ds;
  });
}

export function importCOVIDHosp({
  states,
  issues,
}: {
  states: string;
  issues?: number | null;
}): Promise<DataGroup | null> {
  const regionLabel = covidHospLocations.find((d) => d.value === states)?.label ?? '?';
  let title = `[API] COVID Hospitalization: ${regionLabel}`;
  const additionalLabels = {
    titleLabel: 'COVID Hospitalization',
    selectionLabel: 'location: ' + regionLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/covid_hosp.html',
    dataSourceDescription:
      'This dataset provides daily surveys of hospital COVID-19 capacity and patient impact, as reported by US hospitals. Data is acquired from HealthData.gov. It is a mirror of the “COVID-19 Reported Patient Impact and Hospital Capacity by State Timeseries” and “COVID-19 Reported Patient Impact and Hospital Capacity by State” datasets provided by HHS via healthdata.gov. The latter provides more frequent updates, so it is combined with the former to create a single dataset which is as recent as possible.',
  };
  if (issues != null) {
    title += ` (issued on: ${issues})`;
  } else {
    title += ' (most recent issue)';
  }
  return loadDataSet(
    title,
    'covid_hosp_state_timeseries',
    {
      dates: epiRange(firstDate.covid_hosp, currentDate),
    },
    { states, issues },
    [
      'hospital_onset_covid',
      'hospital_onset_covid_coverage',
      'inpatient_beds',
      'inpatient_beds_coverage',
      'inpatient_beds_used',
      'inpatient_beds_used_coverage',
      'inpatient_beds_used_covid',
      'inpatient_beds_used_covid_coverage',
      'previous_day_admission_adult_covid_confirmed',
      'previous_day_admission_adult_covid_confirmed_coverage',
      'previous_day_admission_adult_covid_suspected',
      'previous_day_admission_adult_covid_suspected_coverage',
      'previous_day_admission_pediatric_covid_confirmed',
      'previous_day_admission_pediatric_covid_confirmed_coverage',
      'previous_day_admission_pediatric_covid_suspected',
      'previous_day_admission_pediatric_covid_suspected_coverage',
      'staffed_adult_icu_bed_occupancy',
      'staffed_adult_icu_bed_occupancy_coverage',
      'staffed_icu_adult_patients_confirmed_suspected_covid',
      'staffed_icu_adult_patients_confirmed_suspected_covid_coverage',
      'staffed_icu_adult_patients_confirmed_covid',
      'staffed_icu_adult_patients_confirmed_covid_coverage',
      'total_adult_patients_hosp_confirmed_suspected_covid',
      'total_adult_patients_hosp_confirmed_suspected_covid_coverage',
      'total_adult_patients_hosp_confirmed_covid',
      'total_adult_patients_hosp_confirmed_covid_coverage',
      'total_pediatric_patients_hosp_confirmed_suspected_covid',
      'total_pediatric_patients_hosp_confirmed_suspected_covid_coverage',
      'total_pediatric_patients_hosp_confirmed_covid',
      'total_pediatric_patients_hosp_confirmed_covid_coverage',
      'total_staffed_adult_icu_beds',
      'total_staffed_adult_icu_beds_coverage',
      'inpatient_beds_utilization',
      'inpatient_beds_utilization_coverage',
      'inpatient_beds_utilization_numerator',
      'inpatient_beds_utilization_denominator',
      'percent_of_inpatients_with_covid',
      'percent_of_inpatients_with_covid_coverage',
      'percent_of_inpatients_with_covid_numerator',
      'percent_of_inpatients_with_covid_denominator',
      'inpatient_bed_covid_utilization',
      'inpatient_bed_covid_utilization_coverage',
      'inpatient_bed_covid_utilization_numerator',
      'inpatient_bed_covid_utilization_denominator',
      'adult_icu_bed_covid_utilization',
      'adult_icu_bed_covid_utilization_coverage',
      'adult_icu_bed_covid_utilization_numerator',
      'adult_icu_bed_covid_utilization_denominator',
      'adult_icu_bed_utilization',
      'adult_icu_bed_utilization_coverage',
      'adult_icu_bed_utilization_numerator',
      'adult_icu_bed_utilization_denominator',
    ],
    '',
    {},
    additionalLabels,
  ).then((ds) => {
    if (ds instanceof DataGroup) {
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
    }
    return ds;
  });
}

// The FluSurv rate columns. In v4 these are value columns on a single `flusurv`
// row; in v5 they are individual signals under the `flusurv` source, split back
// apart via `seriesKey: 'signal'`. The two lists are identical by design, so both
// routes produce the same series names.
const FLUSURV_RATE_SIGNALS = [
  'rate_age_0',
  'rate_age_0tlt1',
  'rate_age_1',
  'rate_age_12t17',
  'rate_age_18t29',
  'rate_age_1t4',
  'rate_age_2',
  'rate_age_3',
  'rate_age_30t39',
  'rate_age_4',
  'rate_age_40t49',
  'rate_age_5',
  'rate_age_5t11',
  'rate_age_6',
  'rate_age_7',
  'rate_age_gte18',
  'rate_age_gte75',
  'rate_age_lt18',
  'rate_flu_a',
  'rate_flu_b',
  'rate_overall',
  'rate_race_asian',
  'rate_race_black',
  'rate_race_hisp',
  'rate_race_natamer',
  'rate_race_white',
  'rate_sex_female',
  'rate_sex_male',
];

// Signal used to probe v5 availability on behalf of all of FLUSURV_RATE_SIGNALS.
export const FLUSURV_SENTINEL_SIGNAL = 'rate_overall';

// v4 takes a single `locations` value; v5 splits the same set across two geo types.
// The three `network_*` aggregates and the two New York sites are `flusurv_site`;
// everything else is a two-letter state code. v5 spells all of them lowercase.
function fluSurvV5Geo(locations: string): { geo_type: string; geo_value: string } {
  const isSite = locations.startsWith('network_') || locations.startsWith('NY_');
  return { geo_type: isSite ? 'flusurv_site' : 'state', geo_value: locations.toLowerCase() };
}

function isoDate(date: EpiDate): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getYear()}-${pad(date.getMonth())}-${pad(date.getDay())}`;
}

// v4 expresses "as of" as an epiweek; v5 wants a calendar date. `fromEpiweek`
// returns the Wednesday of the week, so +3 days lands on the Saturday - the end of
// the epiweek, and therefore the cutoff that includes everything published in it.
function issueToSnapshotDate(issues: number): string {
  return isoDate(EpiDate.fromEpiweek(Math.floor(issues / 100), issues % 100).addDays(3));
}

export function importFluSurv({
  locations,
  issues,
  lag,
}: {
  locations: string;
  issues?: number | null;
  lag?: number | null;
}): Promise<DataGroup | null> {
  const regionLabel = fluSurvRegions.find((d) => d.value === locations)?.label ?? '?';
  const additionalLabels = {
    titleLabel: 'FluSurv',
    selectionLabel: 'location: ' + regionLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/flusurv.html',
    dataSourceDescription:
      'This data source provides laboratory-confirmed influenza hospitalization rates from the CDC’s Influenza Hospitalization Surveillance Network (FluSurv-NET). The data includes age-stratified hospitalization rates and rates by race, sex, and flu type, when available.',
  };
  // Resolved here as well as inside loadDataSetWithFallback so the title can reflect
  // the route taken. Both calls share getV5Metadata's cached promise, so this costs
  // no extra request and the two decisions cannot disagree.
  return isAvailableInV5('flusurv', FLUSURV_SENTINEL_SIGNAL)
    .then((useV5) => {
      // v5 has no publication-lag concept. Rather than serve a lagged request from
      // v4 - which is frozen, so its series would be quietly incomparable to live v5
      // ones on the same chart - lag is dropped whenever v5 is serving this source.
      // FluSurv.svelte hides the lag control in that case; this covers shared links
      // created before it was hidden.
      const effectiveLag = useV5 ? null : lag;
      const title = appendIssueToTitle(`[API] FluSurv: ${regionLabel}`, { issues, lag: effectiveLag });
      return loadDataSetWithFallback(
        title,
        'flusurv',
        FLUSURV_SENTINEL_SIGNAL,
        '',
        additionalLabels,
        {
          endpoint: 'flusurv',
          fixedParams: {
            epiweeks: epiRange(firstEpiWeek.flusurv, currentEpiWeek),
          },
          userParams: { locations, issues, lag },
          columns: FLUSURV_RATE_SIGNALS,
          baseUrl: ENDPOINT,
          // v4 honours `lag`, so its data - including a retry after an empty v5
          // answer, when `title` above has dropped the lag - is titled with it.
          title: appendIssueToTitle(`[API] FluSurv: ${regionLabel}`, { issues, lag }),
        },
        {
          // `endpoint` stays 'flusurv': it is the key persisted as `params._endpoint`
          // and the one `deriveLinkDefaults`'s `lookups` table resolves shared-link
          // re-imports by. The URL path is 'viz' (see apiPath).
          endpoint: 'flusurv',
          apiPath: 'viz',
          fixedParams: {},
          userParams: {
            source: 'flusurv',
            signal: FLUSURV_RATE_SIGNALS.join(','),
            ...fluSurvV5Geo(locations),
            // cleanParams drops this when no issue is selected.
            snapshot_date: issues != null ? issueToSnapshotDate(issues) : null,
          },
          // v5 returns one `value` column tagged by `signal`; the empty renaming makes
          // each series take its signal name alone, matching the v4 column names.
          columns: ['value'],
          columnRenamings: { value: '' },
          seriesKey: 'signal',
          // Deliberately no expectedSeriesKeyValues: most locations carry only a
          // subset of the 28 signals, and listing the rest as "(no data)" in the tree
          // would be noise. v4 simply omits empty columns; this matches.
          // Persisted alongside the URL params (but never sent) so a reloaded shared
          // link still has `locations` and `issues` when importFluSurv re-destructures
          // its arguments - neither appears in the v5 request itself. `lag` is
          // intentionally absent; it no longer applies on this route.
          displayParams: { locations, issues },
          baseUrl: CAST_API_V5_ENDPOINT,
        },
      );
    })
    .then((ds) => {
      if (ds instanceof DataGroup) {
        ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
        ds.dataSourceDescription = additionalLabels.dataSourceDescription;
      }
      return ds;
    });
}

// v5 signal names for ILINet. v5 has no per-age signals: the age breakdown is the
// `age_group` extra key on `num_ili`, so one `num_ili` request returns every age
// group, with 'all' being the overall count. Every other signal is 'all' only.
const FLUVIEW_ILINET_SIGNALS = ['wili', 'ili', 'num_ili', 'num_patients', 'num_providers'];

// v5 `num_ili` age_group -> v4 column. Confirmed against live data rather than
// inferred: for nat, every pair below is equal on both APIs (201040 and 202340 for
// all but 25-64, which v4 last reports in 2010; 199740 for that one). Naming the
// series with the v4 columns keeps both routes producing the same series names,
// which is what shared links and epiportal's links match on (e.g. title num_age_0).
const FLUVIEW_ILINET_AGE_GROUP_TO_V4: Record<string, string> = {
  '0-4': 'num_age_0',
  '5-24': 'num_age_1',
  '25-64': 'num_age_2',
  '25-49': 'num_age_3',
  '50-64': 'num_age_4',
  '65+': 'num_age_5',
};

// Series key for v5 ILINet rows: the signal for the 'all' age group, the v4 age
// column for an age-specific `num_ili` row. An age group with no v4 equivalent
// keeps a readable, distinct name rather than being folded into `num_ili`.
export function fluViewV5SeriesKey(row: Record<string, unknown>): string | null {
  const signal = row.signal != null ? String(row.signal) : null;
  const ageGroup = row.age_group != null ? String(row.age_group) : 'all';
  if (signal == null || ageGroup === 'all') {
    return signal;
  }
  return (signal === 'num_ili' ? FLUVIEW_ILINET_AGE_GROUP_TO_V4[ageGroup] : undefined) ?? `${signal} ${ageGroup}`;
}

// Signal used to probe v5 availability on behalf of all of FLUVIEW_ILINET_SIGNALS.
export const FLUVIEW_SENTINEL_SIGNAL = 'wili';

// The v4 regions v5 files as `state` under a different name, or that the v4 list
// spells in lowercase (territories). v5's `state` geo_type also covers NYC and NY
// minus NYC, under its own names. Each pair was checked against live data: for
// ILINet every signal matches v4 exactly, over all 581-842 weeks each has.
const FLUVIEW_V5_STATE_RENAMES: Record<string, string> = {
  jfk: 'nyc',
  ny_minus_jfk: 'ny_minus_nyc',
  pr: 'pr',
  vi: 'vi',
};

// v4 names every FluView region in one flat `regions` namespace; v5 splits them
// across four geo types. Returns null for the regions v5 has no data for at all -
// the other three territories (as, mp, gu) and the two remaining cities (ord, lax),
// which v4 has nothing for either - which pins those selections to v4 (see
// loadDataSetWithFallback's null `v5` variant).
//
// Case carries meaning in the v4 list and is what separates the groups here:
// states are the only uppercase two-letter values, territories are lowercase.
export function fluViewV5Geo(regions: string): { geo_type: string; geo_value: string } | null {
  if (regions === 'nat') {
    return { geo_type: 'nation', geo_value: 'us' };
  }
  const hhs = /^hhs(\d{1,2})$/.exec(regions);
  if (hhs) {
    return { geo_type: 'hhs', geo_value: hhs[1] };
  }
  const census = /^cen(\d)$/.exec(regions);
  if (census) {
    return { geo_type: 'census_division', geo_value: census[1] };
  }
  if (/^[A-Z]{2}$/.test(regions)) {
    return { geo_type: 'state', geo_value: regions.toLowerCase() };
  }
  const renamed = FLUVIEW_V5_STATE_RENAMES[regions];
  return renamed != null ? { geo_type: 'state', geo_value: renamed } : null;
}

// Display label for a FluView region. Links built elsewhere (e.g. epiportal) may
// spell a territory in uppercase, `PR`, where the region list has `pr`; v4 and
// v5 both accept either, so the label lookup does too rather than showing '?'.
function fluViewRegionLabel(regions: string): string {
  const exact = fluViewRegions.find((d) => d.value === regions);
  const lower = regions.toLowerCase();
  return (exact ?? fluViewRegions.find((d) => d.value.toLowerCase() === lower))?.label ?? '?';
}

// v5 publishes no `wili` for state-level locations (states, NYC, NY minus NYC):
// weighting by state population means nothing within one state, and v4's state
// `wili` is identical to its `ili` (0 differences over 842 weeks for PA, CA, jfk
// and ny_minus_jfk). So a state loaded from v5 gets its %wILI series from %ILI,
// keeping %wILI - the default series, and what shared and epiportal links name -
// available without v4. A group loaded from v4 already has %wILI and is left alone.
function addStateWiliFromIli(group: DataGroup): void {
  const datasets = group.datasets;
  if (datasets.some((d) => d instanceof DataSet && d.title === '%wILI')) {
    return;
  }
  const iliIndex = datasets.findIndex((d) => d instanceof DataSet && d.title === '%ILI');
  if (iliIndex < 0) {
    return;
  }
  const ili = datasets[iliIndex] as DataSet;
  datasets.splice(iliIndex, 0, new DataSet(ili.data, '%wILI', ili.params));
}

export function importFluView({
  regions,
  issues,
  lag,
  auth,
}: {
  regions: string;
  issues?: number | null;
  lag?: number | null;
  auth?: string;
}): Promise<DataGroup | null> {
  const regionLabel = fluViewRegionLabel(regions);
  const additionalLabels = {
    titleLabel: 'ILINet (aka FluView)',
    selectionLabel: 'location: ' + regionLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/fluview.html',
    dataSourceDescription:
      'The fluview endpoint reports influenza-like illness (ILI) data sourced from the U.S. Outpatient Influenza-like Illness Surveillance Network (ILINet) dashboard. Data is sourced from both ILINet (public health labs) and WHO_NREVSS (clinical labs).',
  };
  const v5Geo = fluViewV5Geo(regions);
  // Resolved here as well as inside loadDataSetWithFallback so the title, the lag
  // handling and the auth token can all reflect the route taken. Both calls share
  // getV5Metadata's cached promise, so this costs no extra request.
  return (v5Geo == null ? Promise.resolve(false) : isAvailableInV5('fluview_ilinet', FLUVIEW_SENTINEL_SIGNAL))
    .then((useV5) => {
      // v5 has no publication-lag concept - see importFluSurv.
      const effectiveLag = useV5 ? null : lag;
      const title = appendIssueToTitle(`[API] ILINet (aka FluView): ${regionLabel}`, { issues, lag: effectiveLag });
      return loadDataSetWithFallback(
        title,
        'fluview_ilinet',
        FLUVIEW_SENTINEL_SIGNAL,
        // `auth` is a v4 credential and v5's /viz/ declares no such parameter, so it
        // is not forwarded to the v5 host.
        useV5 ? '' : auth ?? '',
        additionalLabels,
        {
          endpoint: 'fluview',
          fixedParams: {
            epiweeks: epiRange(firstEpiWeek.fluview, currentEpiWeek),
          },
          userParams: { regions, issues, lag },
          columns: [
            'wili',
            'ili',
            'num_ili',
            'num_patients',
            'num_providers',
            'num_age_0',
            'num_age_1',
            'num_age_2',
            'num_age_3',
            'num_age_4',
            'num_age_5',
          ],
          columnRenamings: {
            wili: '%wILI',
            ili: '%ILI',
          },
          baseUrl: ENDPOINT,
          // Also used when v5 answered empty and this is the retry: the key passed
          // above is '' on the v5 route, which would send the retry anonymously.
          apiKey: auth ?? '',
          // Titled with `lag`, which v4 honours - see importFluSurv.
          title: appendIssueToTitle(`[API] ILINet (aka FluView): ${regionLabel}`, { issues, lag }),
        },
        v5Geo == null
          ? null
          : {
              // `endpoint` stays 'fluview': it is the key persisted as
              // `params._endpoint` and the one `deriveLinkDefaults`'s `lookups` table
              // resolves shared-link re-imports by. The URL path is 'viz'.
              endpoint: 'fluview',
              apiPath: 'viz',
              fixedParams: {},
              userParams: {
                source: 'fluview_ilinet',
                signal: FLUVIEW_ILINET_SIGNALS.join(','),
                ...v5Geo,
                snapshot_date: issues != null ? issueToSnapshotDate(issues) : null,
              },
              columns: ['value'],
              // Empty renaming for the column, so each series is named by its signal;
              // the two percentage signals keep the v4 display names so `defaultEnabled`
              // and shared-link title matching survive a v4/v5 switch.
              columnRenamings: { value: '', wili: '%wILI', ili: '%ILI' },
              seriesKey: fluViewV5SeriesKey,
              displayParams: { regions, issues },
              baseUrl: CAST_API_V5_ENDPOINT,
            },
      );
    })
    .then((ds) => {
      if (ds instanceof DataGroup && v5Geo?.geo_type === 'state') {
        addStateWiliFromIli(ds);
      }
      // get inside the Promise and make sure its not null,
      // then enable display of 'percent weighted ILI' data
      if (ds instanceof DataGroup) {
        ds.defaultEnabled = ['%wILI'];
        ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
        ds.dataSourceDescription = additionalLabels.dataSourceDescription;
      }
      return ds;
    });
}

// v5 signal names for the clinical-labs series, paired with the v4 column name each
// one carries. The correspondence was confirmed against live data rather than
// inferred from the names: for nat/201740-201742 every v4 column equals its v5
// signal exactly (e.g. total_a 230 == positive_a 230). Renaming them back to the v4
// spellings keeps both routes producing the same series names, which is what lets
// `defaultEnabled` and shared-link title matching survive a v4/v5 switch.
const FLUVIEW_CLINICAL_V5_TO_V4 = {
  total_specimens: 'total_specimens',
  positive_a: 'total_a',
  positive_b: 'total_b',
  pct_positive: 'percent_positive',
  pct_positive_a: 'percent_a',
  pct_positive_b: 'percent_b',
};

// Signal used to probe v5 availability on behalf of all of the clinical signals.
export const FLUVIEW_CLINICAL_SENTINEL_SIGNAL = 'pct_positive';

export function importFluViewClinical({
  regions,
  issues,
  lag,
}: {
  regions: string;
  issues?: number | null;
  lag?: number | null;
}): Promise<DataGroup | null> {
  const regionLabel = fluViewRegionLabel(regions);
  const additionalLabels = {
    titleLabel: 'FluView Clinical',
    selectionLabel: 'location: ' + regionLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/fluview_clinical.html',
    dataSourceDescription:
      'This data source provides age-stratified clinical data based on laboratory-confirmed influenza reports from the US FluView dashboard.',
  };
  // Same region namespace as ILINet, so the same geo mapping and the same v4-only
  // regions apply (see fluViewV5Geo).
  const v5Geo = fluViewV5Geo(regions);
  return (
    v5Geo == null
      ? Promise.resolve(false)
      : isAvailableInV5('fluview_resp_lab_clinical', FLUVIEW_CLINICAL_SENTINEL_SIGNAL)
  )
    .then((useV5) => {
      // v5 has no publication-lag concept - see importFluSurv.
      const effectiveLag = useV5 ? null : lag;
      const title = appendIssueToTitle(`[API] FluView Clinical: ${regionLabel}`, { issues, lag: effectiveLag });
      return loadDataSetWithFallback(
        title,
        'fluview_resp_lab_clinical',
        FLUVIEW_CLINICAL_SENTINEL_SIGNAL,
        '',
        additionalLabels,
        {
          endpoint: 'fluview_clinical',
          fixedParams: {
            epiweeks: epiRange(firstEpiWeek.fluview, currentEpiWeek),
          },
          userParams: { regions, issues, lag },
          columns: ['total_specimens', 'total_a', 'total_b', 'percent_positive', 'percent_a', 'percent_b'],
          baseUrl: ENDPOINT,
          // Titled with `lag`, which v4 honours - see importFluSurv.
          title: appendIssueToTitle(`[API] FluView Clinical: ${regionLabel}`, { issues, lag }),
        },
        v5Geo == null
          ? null
          : {
              // `endpoint` stays 'fluview_clinical': it is the key persisted as
              // `params._endpoint` and the one `deriveLinkDefaults`'s `lookups` table
              // resolves shared-link re-imports by. The URL path is 'viz'.
              endpoint: 'fluview_clinical',
              apiPath: 'viz',
              fixedParams: {},
              userParams: {
                source: 'fluview_resp_lab_clinical',
                signal: Object.keys(FLUVIEW_CLINICAL_V5_TO_V4).join(','),
                ...v5Geo,
                snapshot_date: issues != null ? issueToSnapshotDate(issues) : null,
              },
              columns: ['value'],
              // Empty renaming for the column, so each series is named by its signal,
              // then each signal is relabelled to its v4 equivalent.
              columnRenamings: { value: '', ...FLUVIEW_CLINICAL_V5_TO_V4 },
              seriesKey: 'signal',
              displayParams: { regions, issues },
              baseUrl: CAST_API_V5_ENDPOINT,
            },
      );
    })
    .then((ds) => {
      // get inside the Promise and make sure its not null,
      // then enable display of 'percent_positive' data
      if (ds instanceof DataGroup) {
        ds.defaultEnabled = ['percent_positive'];
        ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
        ds.dataSourceDescription = additionalLabels.dataSourceDescription;
      }
      return ds;
    });
}

export function importGFT({ locations }: { locations: string }): Promise<DataGroup | null> {
  const regionLabel = gftLocations.find((d) => d.value === locations)?.label ?? '?';
  const title = `[API] GFT: ${regionLabel}`;
  const additionalLabels = {
    titleLabel: 'GFT',
    selectionLabel: 'location: ' + regionLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/gft.html',
    dataSourceDescription:
      'This data source provides a historical estimate of influenza activity based on the aggregated volume of search queries related to flu symptoms, treatments, and related topics. The data is sourced from Google Flu Trends (GFT), which used these query volumes to model ILI rates.',
  };
  return loadDataSet(
    title,
    'gft',
    {
      epiweeks: epiRange(firstEpiWeek.gft, currentEpiWeek),
    },
    { locations },
    ['num'],
    '',
    {},
    additionalLabels,
  ).then((ds) => {
    if (ds instanceof DataGroup) {
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
    }
    return ds;
  });
}

export function importGHT({
  auth,
  locations,
  query,
}: {
  auth: string;
  locations: string;
  query: string;
}): Promise<DataGroup | null> {
  const regionLabel = ghtLocations.find((d) => d.value === locations)?.label ?? '?';
  const title = `[API] GHT: ${regionLabel} [${query}]`;
  const additionalLabels = {
    titleLabel: 'GHT',
    selectionLabel: 'location: ' + regionLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/ght.html',
    dataSourceDescription:
      'The ght endpoint provides access to Google Health Trends data, which tracks the aggregated volume of search queries related to specific influenza symptoms and treatments.',
  };
  return loadDataSet(
    title,
    'ght',
    {
      epiweeks: epiRange(firstEpiWeek.ght, currentEpiWeek),
    },
    { locations, query },
    ['value'],
    auth,
    {},
    additionalLabels,
  ).then((ds) => {
    if (ds instanceof DataGroup) {
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
    }
    return ds;
  });
}

export function importNIDSSDengue({ locations }: { locations: string }): Promise<DataGroup | null> {
  const regionLabel = nidssDengueLocations.find((d) => d.value === locations)?.label ?? '?';
  const title = `[API] NIDSS-Dengue: ${regionLabel}`;
  const additionalLabels = {
    titleLabel: 'NIDSS-Dengue',
    selectionLabel: 'location: ' + regionLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/nidss_dengue.html',
    dataSourceDescription:
      'This endpoint reports counts of confirmed dengue cases from the Taiwan National Infectious Disease Statistics System (NIDSS) via the Taiwan CDC.',
  };
  return loadDataSet(
    title,
    'nidss_dengue',
    {
      epiweeks: epiRange(firstEpiWeek.nidss_dengue, currentEpiWeek),
    },
    { locations },
    ['count'],
    '',
    {},
    additionalLabels,
  ).then((ds) => {
    if (ds instanceof DataGroup) {
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
    }
    return ds;
  });
}

export function importNIDSSFlu({
  regions,
  issues,
  lag,
}: {
  regions: string;
  issues?: number | null;
  lag?: number | null;
}): Promise<DataGroup | null> {
  const regionLabel = nidssFluLocations.find((d) => d.value === regions)?.label ?? '?';
  const title = appendIssueToTitle(`[API] NIDSS-influenza: ${regionLabel}`, { issues, lag });
  const additionalLabels = {
    titleLabel: 'NIDSS-influenza',
    selectionLabel: 'location: ' + regionLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/nidss_flu.html',
    dataSourceDescription:
      'This endpoint provides weekly influenza case counts for Taiwan, as reported by the Taiwan National Infectious Disease Statistics System (NIDSS) via the Taiwan CDC.',
  };
  return loadDataSet(
    title,
    'nidss_flu',
    {
      epiweeks: epiRange(firstEpiWeek.nidss_flu, currentEpiWeek),
    },
    { regions, issues, lag },
    ['visits', 'ili'],
    '',
    {},
    additionalLabels,
  ).then((ds) => {
    if (ds instanceof DataGroup) {
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
    }
    return ds;
  });
}

export function importNowcast({ locations }: { locations: string }): Promise<DataGroup | null> {
  const regionLabel = nowcastLocations.find((d) => d.value === locations)?.label ?? '?';
  const title = `[API] Delphi Nowcast: ${regionLabel}`;
  const additionalLabels = {
    titleLabel: 'Delphi Nowcast',
    selectionLabel: 'location: ' + regionLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/nowcast.html',
    dataSourceDescription:
      'This endpoint provides Delphi’s nowcast estimates of the percentage of outpatient visits due to Influenza-Like Illness (ILI).',
  };
  return loadDataSet(
    title,
    'nowcast',
    {
      epiweeks: epiRange(firstEpiWeek.nowcast, currentEpiWeek),
    },
    { locations },
    ['value', 'std'],
    '',
    {},
    additionalLabels,
  ).then((ds) => {
    if (ds instanceof DataGroup) {
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
    }
    return ds;
  });
}
export function importQuidel({ auth, locations }: { auth: string; locations: string }): Promise<DataGroup | null> {
  const regionLabel = quidelLocations.find((d) => d.value === locations)?.label ?? '?';
  const title = `[API] Quidel Data: ${regionLabel}`;
  const additionalLabels = {
    titleLabel: 'Quidel Data',
    selectionLabel: 'location: ' + regionLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/quidel.html',
    dataSourceDescription:
      'This data source provides influenza testing data from Quidel Corporation, covering HHS health regions. Data is aggregated by unique device. Covers US states (excluding some like FL in older mappings).',
  };
  return loadDataSet(
    title,
    'quidel',
    {
      epiweeks: epiRange(firstEpiWeek.quidel, currentEpiWeek),
    },
    { locations },
    ['value'],
    auth,
    {},
    additionalLabels,
  ).then((ds) => {
    if (ds instanceof DataGroup) {
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
    }
    return ds;
  });
}
export function importSensors({
  auth,
  names,
  locations,
}: {
  auth: string;
  names: string;
  locations: string;
}): Promise<DataGroup | null> {
  const regionLabel = sensorLocations.find((d) => d.value === locations)?.label ?? '?';
  const namesLabel = sensorNames.find((d) => d.value === names)?.label ?? '?';
  const title = `[API] Delphi Sensor: ${namesLabel}: ${regionLabel}`;
  const additionalLabels = {
    titleLabel: 'Delphi Sensor (' + namesLabel + ')',
    selectionLabel: 'location: ' + regionLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/sensors.html',
    dataSourceDescription:
      'This endpoint provides access to Delphi’s digital surveillance sensor estimates for seasonal influenza-like illness (ILI). It aggregates signals from multiple digital sources, including Google Health Trends, Wikipedia access counts, Twitter posts, and CDC web traffic, to provide real-time indicators of flu activity before official clinical reports are finalized.',
  };
  return loadDataSet(
    title,
    'sensors',
    {
      epiweeks: epiRange(firstEpiWeek.sensors, currentEpiWeek),
    },
    { names, locations },
    ['value'],
    auth,
    {},
    additionalLabels,
  ).then((ds) => {
    if (ds instanceof DataGroup) {
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
    }
    return ds;
  });
}
// twtr
export function importTwitter({
  auth,
  locations,
  resolution,
}: {
  auth: string;
  locations: string;
  resolution: 'daily' | 'weekly';
}): Promise<DataGroup | null> {
  const regionLabel = twitterLocations.find((d) => d.value === locations)?.label ?? '?';
  const title = `[API] Twitter: ${regionLabel}, ${resolution[0].toUpperCase()}${resolution.slice(1)}`;
  const additionalLabels = {
    titleLabel: 'Twitter',
    selectionLabel: 'location: ' + regionLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/twitter.html',
    dataSourceDescription:
      'This data source provides estimates of influenza activity derived from the content of public Twitter posts. The data was processed by HealthTweets.org using natural language processing (NLP) to classify tweets as flu-related.',
  };
  return loadDataSet(
    title,
    'twitter',
    resolution === 'daily'
      ? {
          dates: epiRange(firstDate.twitter, currentDate),
        }
      : {
          epiweeks: epiRange(firstEpiWeek.twitter, currentEpiWeek),
        },
    { locations, resolution },
    ['num', 'total', 'percent'],
    auth,
    {},
    additionalLabels,
  ).then((ds) => {
    if (ds instanceof DataGroup) {
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
    }
    return ds;
  });
}
export function importWiki({
  articles,
  resolution,
  hour,
  language = 'en',
}: {
  articles: string;
  resolution: 'daily' | 'weekly';
  hour?: number | null;
  language?: string;
}): Promise<DataGroup | null> {
  const articleLabel = wikiArticles.find((d) => d.value === articles)?.label ?? '?';
  let title = `[API] Wiki: ${articleLabel}, ${resolution[0].toUpperCase()}${resolution.slice(1)}`;
  const additionalLabels = {
    titleLabel: 'Wiki',
    selectionLabel: 'article: ' + articleLabel,
    dataSourceDocumentationUrl: 'https://cmu-delphi.github.io/delphi-epidata/api/wiki.html',
    dataSourceDescription:
      'This data source measures public interest in health topics by tracking access counts for specific influenza-related articles on English-language Wikipedia. Delphi aggregates these counts from Wikimedia’s public pageview dumps, providing a proxy for information-seeking behavior and public awareness of the flu.',
  };
  if (hour != null) {
    title += ` (${hour})`;
  }
  return loadDataSet(
    title,
    'wiki',
    resolution === 'daily'
      ? {
          dates: epiRange(firstDate.wiki, currentDate),
        }
      : {
          epiweeks: epiRange(firstEpiWeek.wiki, currentEpiWeek),
        },
    { articles, hour, language, resolution },
    ['count', 'total', 'value'],
    '',
    {},
    additionalLabels,
  ).then((ds) => {
    if (ds instanceof DataGroup) {
      ds.dataSourceDocumentationUrl = additionalLabels.dataSourceDocumentationUrl;
      ds.dataSourceDescription = additionalLabels.dataSourceDescription;
    }
    return ds;
  });
}

export function fetchNWSSGeoValues(api_key: string): Promise<NWSSGeoValue[]> {
  const url = new URL(CAST_API_V5_ENDPOINT + '/geomap/nwss_sewershed_crosswalk/?other_geo_type=county');
  if (api_key !== '') {
    url.searchParams.set('token', api_key);
  }
  return fetch(url.toString())
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      return response.text();
    })
    .then((text) => {
      const rows = text.trim().split(/\r?\n/);
      if (rows.length < 2) return [];

      const header = rows[0].split(',').map((h) => h.trim());
      const fromIdx = header.indexOf('from_val');
      const toIdx = header.indexOf('to_val');
      const toNameIdx = header.indexOf('to_name');

      const byCounty = new Map<string, { name: string; sewersheds: string[] }>();
      for (let i = 1; i < rows.length; i++) {
        const cols = rows[i].split(',');
        const sewershedId = cols[fromIdx]?.trim();
        const countyFips = cols[toIdx]?.trim();
        const countyName = cols[toNameIdx]?.trim();
        if (!sewershedId || !countyFips || !countyName) continue;
        const entry = byCounty.get(countyFips) ?? { name: countyName || countyFips, sewersheds: [] };
        entry.sewersheds.push(sewershedId);
        byCounty.set(countyFips, entry);
      }

      return [...byCounty.values()].map((e) => ({ county: e.name, sewersheds: e.sewersheds }));
    })
    .catch((error) => {
      console.error('Error fetching NWSS geo values:', error);
      return [];
    });
}
