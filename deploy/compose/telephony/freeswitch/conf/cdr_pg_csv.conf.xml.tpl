<configuration name="cdr_pg_csv.conf" description="ZenConnect CDRs to PostgreSQL (table cdrs, RLS by tenant)">
  <settings>
    <param name="db-info" value="host=127.0.0.1 port=5432 dbname=__DB_NAME__ user=zen_cdr password=__DB_PASSWORD__ connect_timeout=5"/>
    <param name="db-table" value="cdrs"/>
    <param name="legs" value="a"/>
    <param name="spool-format" value="sql"/>
    <param name="rotate-on-hup" value="true"/>
  </settings>
  <schema>
    <field var="zen_tenant_id" column="tenant_id"/>
    <field var="uuid" column="call_uuid"/>
    <field var="sip_call_id"/>
    <field var="caller_id_number"/>
    <field var="destination_number"/>
    <field var="context"/>
    <field var="start_stamp"/>
    <field var="answer_stamp"/>
    <field var="end_stamp"/>
    <field var="duration" quote="false"/>
    <field var="billsec" quote="false"/>
    <field var="hangup_cause"/>
    <field var="zen_route" column="route_tag"/>
    <field var="zen_recording" column="recording_path"/>
    <field var="read_codec"/>
    <field var="write_codec"/>
    <!-- call rules and pricing (030-032): empty = NULL -->
    <field var="zc_e164" column="dialed_e164"/>
    <field var="zc_caller_ext" column="caller_extension"/>
    <field var="zc_call_class" column="call_class"/>
    <field var="zc_trunk_id" column="trunk_id"/>
    <!-- 028: trunk and call quality, set by zc_cdr.lua at hangup (it also corrects zc_trunk_id to the trunk the call went out on); unset = NULL -->
    <field var="zc_dir" column="direction"/>
    <field var="zc_cdr_sip" column="sip_code" quote="false"/>
    <field var="zc_cdr_pdd" column="pdd_ms" quote="false"/>
    <field var="zc_cdr_mos" column="mos" quote="false"/>
    <field var="zc_cdr_jitter" column="jitter_ms" quote="false"/>
    <field var="zc_cdr_loss" column="loss_pct" quote="false"/>
    <!-- 049: billing code dialled as <number>**<code> (feature codes); unset = NULL -->
    <field var="zc_billing_code" column="billing_code"/>
  </schema>
</configuration>
