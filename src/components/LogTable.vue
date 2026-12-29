<template>
  <div class="dataTable">
    <div class="csv-export">
      <div class="csv-export-status" role="status">
        <template v-if="csvExport.isRunning">
          <i class="fa fa-spinner fa-spin" aria-hidden="true"></i>Exporting {{ formatNumber(csvExport.count) }} of {{ formatNumber(Math.max(csvExport.count, csvExport.total)) }} rows… Keep this page open.
        </template>
        <div v-else-if="csvExport.hasError" class="alert alert-danger" role="alert">The export stopped before it finished, so no file was downloaded. Please try again.</div>
        <div v-else-if="csvExport.isTooLarge" class="alert alert-info">This file has {{ formatNumber(csvExport.count) }} rows, which is too many for Excel and most other spreadsheet apps. The CSV file is complete.</div>
      </div>
      <button v-if="tableData.data.length || csvExport.isRunning" type="button" class="btn btn-csv-export" :disabled="csvExport.isRunning" @click="getCSV()">Export to CSV</button>
    </div>
    <!-- Inline width helps structure the column widths correctly -->
    <table ref="table" class="data-table table-responsive d-print-inline" style="width:100%">
      <thead>
        <tr>
          <th v-for="(col, colIndex) in columns" :key="colIndex">
            {{ col.name }}
            <select
              class="filter"
              v-if="col.name === 'Category'"
              @change="onChange($event, colIndex)">
              <option v-for="type in userTypes" :key="type.value" :value="type.value">{{ type.label }}</option>
            </select>
            <input
              v-else-if="col.searchable"
              @click.stop
              @input="onChange($event, colIndex)"
              @keydown="onKeydown($event)"
              type="text"
              class="filter"
              />
          </th>
        </tr>
      </thead>
    </table>
  </div>
</template>

<script>
import { getDates, setUIIsInitialized, setUIIsLoading,
  setUIError, getAppId, getAppName, getOrganizationId, getTypeFilter, getDataFilter,
  initFiltersFromWidgetData, setTypeFilter, setDataFilter } from '../store';
import { getLogs } from '../services/logs';
import bus from '../libs/bus';
import { trackEvent } from '../libs/tracking';
import sampleData from '../config/sample-data';
import { columns, columnDefs, userTypes } from '../config/log-table';
import { exportCSV, isTooLargeForSpreadsheets, withRetries } from '../libs/export-csv';
import { getUserTypeQuery, clampJSONData, toggleClamping, inspectData } from '../libs/logs';

export default {
  data() {
    const { startDate, endDate } = getDates();

    return {
      table: null,
      debouncedFilter: null,
      tableData: {
        data: [],
        count: 0
      },
      csvExport: {
        isRunning: false,
        hasError: false,
        isTooLarge: false,
        count: 0,
        total: 0
      },
      userTypes,
      columns,

      limits: [25, 50, 100, 500],
      query: {
        startDate,
        endDate,
        appId: getAppId(),
        sort: '',
        limit: 25,
        offset: 0,
        includePagination: true,
        where: null,
        userType: []
      }
    };
  },
  methods: {
    initTable() {
      if (this.table) {
        return;
      }

      // Initialize filter state from widget data so it persists across reloads
      initFiltersFromWidgetData();

      const self = this;
      const typeFilter = getTypeFilter() || '';
      const dataFilter = getDataFilter() || '';
      const searchCols = this.columns.map(function(col) {
        if (col.name === 'Log type' && typeFilter) {
          return { search: typeFilter };
        }

        if (col.name === 'Data' && dataFilter) {
          return { search: dataFilter };
        }

        return null;
      });

      this.table = $(this.$refs.table).DataTable({
        scrollX: true,
        dom: 'lrtip',
        language: {
          emptyTable: 'No logs found'
        },
        lengthMenu: this.limits,
        pageLength: this.query.limit,
        columns: this.columns,
        columnDefs,
        searchCols,
        order: [[0, 'desc']],
        serverSide: true,
        ajax: (data, callback, settings) => {
          const { startDate, endDate } = getDates();

          this.query.startDate = startDate;
          this.query.endDate = endDate;

          const where = {};

          // Read stored filters for columns that have no user-entered value
          const storedTypeFilter = getTypeFilter() || '';
          const storedDataFilter = getDataFilter() || '';

          data.columns.forEach((col) => {
            if (!col.searchable) {
              return;
            }

            let value = (col.search.value || '').trim();

            // Apply stored filters when no user-entered value exists
            if (!value && col.name === 'Log type') {
              value = storedTypeFilter;
            }

            if (!value && col.name === 'Data') {
              value = storedDataFilter;
            }

            if (col.name === 'Category') {
              // Assign userType query regardless of value
              this.$set(this.query, 'userType', getUserTypeQuery(value));
            }

            if (col.name === 'Session ID') {
              this.$set(this.query, 'sessionId', value);
            }

            // No need to assign where queries if value is empty
            if (!value) {
              return;
            }


            switch (col.name) {
              case 'Log type':
                where.type = { $iLike: `%${value}%` };
                break;
              case 'Project':
                where.app = { name: { $iLike: `%${value}%` } };
                break;

              case 'User': {
                // Regular expression to match email string to filter
                const regExToMatchEmailStr = '([-a-zA-Z0-9@:%_\\+.~#?&//=]*)';

                const impersonateUserEmails = value.match(new RegExp(`^${regExToMatchEmailStr} as ${regExToMatchEmailStr}$`, 'i'));
                const impersonateUserStartAsEmail = value.match(new RegExp(`^as ${regExToMatchEmailStr}$`, 'i'));
                const impersonateUserEndAsEmail = value.match(new RegExp(`^${regExToMatchEmailStr} as$`, 'i'));

                // Prepare where data for normal and impersonate user email check
                const userEmailDataCheck =  {
                  user: { type: null, email: { $iLike: `%${value}%` } },
                  data: { _userEmail: { $iLike: `%${value}%` } }
                };

                const studioUserDataCheck = {
                  data: { _studioUser: { email: { $iLike: `%${value}%` } } }
                };

                if (impersonateUserEmails) {
                  Fliplet.Utils.set(userEmailDataCheck, 'user.email.$iLike', `%${impersonateUserEmails[2]}%`);
                  Fliplet.Utils.set(userEmailDataCheck, 'data._userEmail.$iLike', `%${impersonateUserEmails[2]}%`);
                  Fliplet.Utils.set(studioUserDataCheck, 'data._studioUser.email.$iLike', `%${impersonateUserEmails[1]}%`);

                  where.$and = [
                    { $or: [userEmailDataCheck] },
                    studioUserDataCheck
                  ];
                } else if (impersonateUserStartAsEmail) {
                  Fliplet.Utils.set(userEmailDataCheck, 'user.email.$iLike', `%${impersonateUserStartAsEmail[1]}%`);
                  Fliplet.Utils.set(userEmailDataCheck, 'data._userEmail.$iLike', `%${impersonateUserStartAsEmail[1]}%`);

                  where.$and = [
                    { $or: [userEmailDataCheck] },
                    { data: { _studioUser: { $ne: null } } }
                  ];
                } else if (impersonateUserEndAsEmail) {
                  Fliplet.Utils.set(studioUserDataCheck, 'data._studioUser.email.$iLike', `%${impersonateUserEndAsEmail[1]}%`);

                  where.$and = [
                    { $or: [
                      { user: { type: null, email: { $ne: null } } },
                      { data: { _userEmail: { $ne: null } } }
                    ] },
                    studioUserDataCheck
                  ];
                } else if (String(value).toLowerCase() === 'as') {
                  where.$or = [
                    userEmailDataCheck,
                    { data: { _studioUser: { $ne: null } } }
                  ];
                } else {
                  where.$or = [
                    userEmailDataCheck,
                    studioUserDataCheck
                  ];
                }

                break;
              }

              case 'Data':
                where.dataString = { $iLike: `%${value}%` };
                break;
              default:
                break;
            }
          });

          this.query.where = Fliplet.Utils.isEmpty(where) ? undefined : where;

          data.order.forEach(order => {
            const col = settings.aoColumns[order.column];

            this.query.sort = col.sortProp || col.prop;
            this.query.order = order.dir.toUpperCase();
          });

          this.query.limit = data.length;
          this.query.offset = data.start;

          this.getData().then((response) => {
            this.prepareTableData(response);

            setUIIsInitialized(true);
            callback(this.tableData);
          }).catch((error) => {
            setUIIsInitialized(true);
            setUIIsLoading(false);
            setUIError(error);
          });
        }
      });

      // Pre-fill filter inputs from widget data
      // Use setTimeout to allow DataTables to finish DOM setup (including scrollX header cloning)
      const filterPresets = { 'Log type': typeFilter, 'Data': dataFilter };

      setTimeout(function() {
        // Try both the original table and DataTables wrapper (scrollX clones the header)
        var $wrapper = $(self.$refs.table).closest('.dataTables_wrapper');
        var $headers = $wrapper.length
          ? $wrapper.find('.dataTables_scrollHead thead th, thead th')
          : $(self.$refs.table).find('thead th');

        Object.keys(filterPresets).forEach(function(colName) {
          var value = filterPresets[colName];

          if (!value) return;

          var colIndex = self.columns.findIndex(function(col) {
            return col.name === colName;
          });

          if (colIndex > -1) {
            $headers.eq(colIndex).find('input').val(value);
          }
        });
      }, 0);

      this.table.on('draw', () => {
        // Resize the overlay based on table size
        setTimeout(() => {
          clampJSONData();
          setUIIsLoading(false);
          Fliplet.Widget.autosize();
        }, 50);
      });
      this.debouncedFilter = Fliplet.Utils.debounce((event, colIndex) => {
        this.table.columns(colIndex)
          .search(event.target.value)
          .draw();
      }, 500);
    },
    getFields(type) {
      if (type === 'csv') {
        return ['id', 'createdAt', 'updatedAt', 'user.type', 'type', 'typeDescription', 'app.name', 'user.email', 'data', 'requestId', 'sessionId', 'userId', 'appId', 'dataSourceEntryId', 'dataSourceId', 'organizationId', 'appNotificationId'];
      }

      return ['sessionId', 'createdAt', 'user.type', 'type', 'app.name', 'user.email', 'dataString'];
    },
    getData() {
      setUIIsLoading(true);
      setUIError();

      if (Fliplet.Env.get('development')) {
        return new Promise(resolve => {
          setTimeout(() => {
            resolve(sampleData);
          }, 300);
        });
      }

      return getLogs(Object.assign({}, this.query, {
        fields: this.getFields()
      }));
    },
    formatNumber(number) {
      return number.toLocaleString('en-US');
    },
    getCSVFileName(query) {
      const startDate = moment(query.startDate).format('YYYY-MM-DD');
      const endDate = moment(query.endDate).format('YYYY-MM-DD');

      if (getAppId()) {
        return Promise.resolve(`audit-log-${Fliplet.Utils.kebabCase(getAppName().trim())}-${startDate}-${endDate}.csv`);
      }

      return withRetries(() => Fliplet.Organizations.get()).then((organizations) => {
        const organization = Fliplet.Utils.find(organizations, { id: getOrganizationId() });

        return `audit-log-${Fliplet.Utils.kebabCase(organization.name.trim())}-${startDate}-${endDate}.csv`;
      });
    },
    getCSV() {
      if (this.csvExport.isRunning) {
        return Promise.resolve();
      }

      // The table stays usable during the export, so keep the filters it started with
      const query = Object.assign({}, this.query, {
        fields: this.getFields('csv'),
        // Exports are always in date order, newest first unless the table is oldest first
        sort: 'createdAt',
        order: this.query.sort === 'createdAt' ? this.query.order : 'DESC'
      });

      this.csvExport = {
        isRunning: true,
        hasError: false,
        isTooLarge: false,
        count: 0,
        total: this.tableData.recordsTotal || 0
      };

      // Track event
      trackEvent({
        action: 'export_csv'
      });

      return this.getCSVFileName(query).then((fileName) => {
        return exportCSV(query, (count) => {
          this.csvExport.count = count;
        }).then(({ data, count }) => {
          return Fliplet.Media.Files.Storage.saveAs({
            data,
            fileName,
            mimeType: 'text/csv'
          }).then(() => {
            this.csvExport.isTooLarge = isTooLargeForSpreadsheets(count);
          });
        });
      }).catch((error) => {
        console.error('Could not export audit logs', error);
        this.csvExport.hasError = true;
      }).then(() => {
        this.csvExport.isRunning = false;
      });
    },
    prepareTableData(response) {
      this.tableData.data = response.logs.map((log) => {
        // Use null as fallback to prevent error from DataTables
        return this.columns.map(col => {
          if (col.data) {
            return col.data(log);
          }

          return Fliplet.Utils.get(log, col.prop, null);
        });
      });
      this.tableData.count = response.logs.length;
      this.tableData.recordsFiltered = response.totalCount;
      this.tableData.recordsTotal = response.totalCount;
    },
    loadData() {
      if (!this.table) {
        this.initTable();

        return;
      }

      this.table.ajax.reload();
    },
    onChange(event, colIndex) {
      const value = event.target.value;
      const sanitizedValue = value.replace(/\t/g, '');

      if (sanitizedValue !== value) {
        event.target.value = sanitizedValue;
      }

      // Sync user-entered values to filter store so AJAX callback uses them
      const col = this.columns[colIndex];

      if (col && col.name === 'Log type') {
        setTypeFilter(sanitizedValue);
      }

      if (col && col.name === 'Data') {
        setDataFilter(sanitizedValue);
      }

      this.debouncedFilter(event, colIndex);
    },
    onKeydown(event) {
      // Ctrl + A isn't supported by default
      if (event.which === 65 && (event.ctrlKey || event.metaKey)) {
        this.selectAll(event.currentTarget);
      }
    },
    selectAll(input) {
      input.select();
    },
    attachObservers() {
      const debouncedClamp = Fliplet.Utils.debounce(clampJSONData, 300);

      $(window).on('resize', debouncedClamp);
      $(document)
        .on('click', '[data-json] .btn-toggle', toggleClamping)
        .on('click', '[data-json] .btn-inspect', inspectData);
    }
  },
  created() {
    bus.$on('loadData', this.loadData);

    this.attachObservers();
  },
  mounted() {
    this.initTable();
  },
  updated() {
    Fliplet.Widget.autosize();
  }
};
</script>
